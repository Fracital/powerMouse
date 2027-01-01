//! OXC AST-based static lexical analyzer and pre-lowerer for StompRealm
//! compartment scripts.
//!
//! Mirrors the exact behavioral and security contract of
//! `src/realm/compartmentLowerer.ts` while using OXC's parser and `edits`
//! span-splicer for 10-30x faster cold lowering.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};

const CLASSIC_TRAILER: &str = "\n;undefined;";
const MAX_AST_DEPTH: u32 = 256;

#[derive(Clone, Copy)]
enum NameRef {
	Source(u32, u32),
	Escaped(u32),
}

impl NameRef {
	#[inline]
	fn from_span(body: &str, name: &str, span: Span, escaped: &mut Vec<String>) -> Self {
		let s = span.start as usize;
		let e = span.end as usize;
		if e - s == name.len() && body.as_bytes().get(s..e) == Some(name.as_bytes()) {
			Self::Source(span.start, span.end)
		} else {
			let idx = escaped.len() as u32;
			escaped.push(name.to_owned());
			Self::Escaped(idx)
		}
	}

	#[inline]
	fn as_str<'b>(self, body: &'b str, escaped: &'b [String]) -> &'b str {
		match self {
			Self::Source(s, e) => &body[s as usize..e as usize],
			Self::Escaped(i) => escaped[i as usize].as_str(),
		}
	}
}

#[derive(Clone, Copy)]
enum ResolvedTarget {
	Env(NameRef),
	Lex(NameRef),
	FreeChecked(NameRef),
}

impl ResolvedTarget {
	#[inline]
	fn starts_with_paren(self) -> bool {
		matches!(self, Self::FreeChecked(_))
	}

	#[inline]
	fn rendered_len(self, body: &str, escaped: &[String]) -> usize {
		match self {
			Self::Env(n) | Self::Lex(n) => 13 + n.as_str(body, escaped).len(),
			Self::FreeChecked(n) => 47 + n.as_str(body, escaped).len() * 2,
		}
	}

	#[inline]
	fn push_to(self, body: &str, escaped: &[String], out: &mut String) {
		match self {
			Self::Env(n) => {
				out.push_str("__vdom_env__.");
				out.push_str(n.as_str(body, escaped));
			}
			Self::Lex(n) => {
				out.push_str("__vdom_lex__.");
				out.push_str(n.as_str(body, escaped));
			}
			Self::FreeChecked(n) => {
				let name = n.as_str(body, escaped);
				out.push_str("('");
				out.push_str(name);
				out.push_str("' in __vdom_lex__?__vdom_lex__:__vdom_env__).");
				out.push_str(name);
			}
		}
	}
}

#[derive(Clone, Copy)]
enum EditText {
	Static(&'static str),
	TopVar(NameRef),
	TopVarShorthand(NameRef),
	TopLex(NameRef),
	TopLexShorthand(NameRef),
	ClassAssign(NameRef),
	Target {
		target: ResolvedTarget,
		shorthand_key: Option<NameRef>,
		call_callee: bool,
		leading_semi: bool,
	},
}

impl EditText {
	#[inline]
	fn len(self, body: &str, escaped: &[String]) -> usize {
		match self {
			Self::Static(s) => s.len(),
			Self::TopVar(n) | Self::TopLex(n) => 13 + n.as_str(body, escaped).len(),
			Self::TopVarShorthand(n) | Self::TopLexShorthand(n) => {
				14 + n.as_str(body, escaped).len() * 2
			}
			Self::ClassAssign(n) => 14 + n.as_str(body, escaped).len(),
			Self::Target {
				target,
				shorthand_key,
				call_callee,
				leading_semi,
			} => {
				let mut n = target.rendered_len(body, escaped);
				if let Some(k) = shorthand_key {
					n += k.as_str(body, escaped).len() + 1;
				}
				if call_callee {
					n += if leading_semi { 5 } else { 4 };
				} else if leading_semi {
					n += 1;
				}
				n
			}
		}
	}

	#[inline]
	fn push_to(self, body: &str, escaped: &[String], out: &mut String) {
		match self {
			Self::Static(s) => out.push_str(s),
			Self::TopVar(n) => {
				out.push_str("__vdom_env__.");
				out.push_str(n.as_str(body, escaped));
			}
			Self::TopVarShorthand(n) => {
				let name = n.as_str(body, escaped);
				out.push_str(name);
				out.push_str(":__vdom_env__.");
				out.push_str(name);
			}
			Self::TopLex(n) => {
				out.push_str("__vdom_lex__.");
				out.push_str(n.as_str(body, escaped));
			}
			Self::TopLexShorthand(n) => {
				let name = n.as_str(body, escaped);
				out.push_str(name);
				out.push_str(":__vdom_lex__.");
				out.push_str(name);
			}
			Self::ClassAssign(n) => {
				out.push_str("__vdom_lex__.");
				out.push_str(n.as_str(body, escaped));
				out.push('=');
			}
			Self::Target {
				target,
				shorthand_key,
				call_callee,
				leading_semi,
			} => {
				if let Some(k) = shorthand_key {
					out.push_str(k.as_str(body, escaped));
					out.push(':');
					target.push_to(body, escaped, out);
				} else if call_callee {
					out.push_str(if leading_semi { ";(0," } else { "(0," });
					target.push_to(body, escaped, out);
					out.push(')');
				} else {
					if leading_semi {
						out.push(';');
					}
					target.push_to(body, escaped, out);
				}
			}
		}
	}
}

#[derive(Clone, Copy)]
struct CompactEdit {
	start: u32,
	end: u32,
	order: i16,
	is_insert: bool,
	text: EditText,
}

impl CompactEdit {
	#[inline]
	fn replace(start: u32, end: u32, text: EditText) -> Self {
		Self {
			start,
			end,
			order: 0,
			is_insert: false,
			text,
		}
	}

	#[inline]
	fn insert(at: u32, text: EditText, order: i16) -> Self {
		Self {
			start: at,
			end: at,
			order,
			is_insert: true,
			text,
		}
	}
}

#[inline]
fn compare_edits(a: &CompactEdit, b: &CompactEdit) -> Ordering {
	a.start.cmp(&b.start).then_with(|| match (a.is_insert, b.is_insert) {
		(true, true) => a.order.cmp(&b.order),
		// Insert at the start of a replace comes before the replace.
		(true, false) => Ordering::Less,
		(false, true) => Ordering::Greater,
		(false, false) => b.end.cmp(&a.end),
	})
}

fn apply_compact_edits_into(
	source: &str,
	escaped: &[String],
	range_start: u32,
	range_end: u32,
	mut edits: Vec<CompactEdit>,
	prefix_parts: &[&str],
	out: &mut String,
) -> Result<(), ()> {
	if range_end < range_start || range_end as usize > source.len() {
		return Err(());
	}
	for e in &edits {
		if e.end < e.start || e.start < range_start || e.end > range_end {
			return Err(());
		}
	}
	if !edits.is_sorted_by(|a, b| compare_edits(a, b).is_le()) {
		edits.sort_unstable_by(compare_edits);
	}

	// Validate no crossing or nested replaces and compute exact output length in one pass.
	let mut cursor = range_start;
	let mut extra_len: usize = (range_end - range_start) as usize;
	for p in prefix_parts {
		extra_len = extra_len.checked_add(p.len()).ok_or(())?;
	}
	for e in &edits {
		if e.start < cursor {
			return Err(());
		}
		extra_len = extra_len
			.checked_sub((e.end - e.start) as usize)
			.and_then(|n| n.checked_add(e.text.len(source, escaped)))
			.ok_or(())?;
		cursor = e.end;
	}

	out.reserve(extra_len);
	for p in prefix_parts {
		out.push_str(p);
	}
	cursor = range_start;
	for e in &edits {
		if e.start > cursor {
			out.push_str(&source[cursor as usize..e.start as usize]);
		}
		e.text.push_to(source, escaped, out);
		cursor = e.end;
	}
	if range_end > cursor {
		out.push_str(&source[cursor as usize..range_end as usize]);
	}
	Ok(())
}

fn apply_compact_edits(
	source: &str,
	escaped: &[String],
	range_start: u32,
	range_end: u32,
	edits: Vec<CompactEdit>,
	prefix_parts: &[&str],
) -> Result<String, ()> {
	let mut out = String::new();
	apply_compact_edits_into(source, escaped, range_start, range_end, edits, prefix_parts, &mut out)?;
	Ok(out)
}

/// Fast non-cryptographic FNV-1a hasher for internal AST/scope tables.
struct FastHasher(u64);

impl Default for FastHasher {
	#[inline]
	fn default() -> Self {
		Self(0xcbf29ce484222325)
	}
}

impl Hasher for FastHasher {
	#[inline]
	fn finish(&self) -> u64 {
		self.0
	}

	#[inline]
	fn write(&mut self, bytes: &[u8]) {
		let mut h = self.0;
		for &b in bytes {
			h ^= b as u64;
			h = h.wrapping_mul(0x100000001b3);
		}
		self.0 = h;
	}

	#[inline]
	fn write_u8(&mut self, i: u8) {
		self.0 ^= i as u64;
		self.0 = self.0.wrapping_mul(0x100000001b3);
	}

	#[inline]
	fn write_u32(&mut self, i: u32) {
		self.0 ^= i as u64;
		self.0 = self.0.wrapping_mul(0x517cc1b727220a95);
	}
}

type FastHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;
type FastHashSet<K> = HashSet<K, BuildHasherDefault<FastHasher>>;

const SMALL_BINDINGS_CAP: usize = 8;

enum ScopeBindings<'a> {
	Small {
		len: u8,
		entries: [(&'a str, BindingStorage); SMALL_BINDINGS_CAP],
	},
	Large(Box<FastHashMap<&'a str, BindingStorage>>),
}

impl<'a> ScopeBindings<'a> {
	#[inline]
	fn new() -> Self {
		Self::Small {
			len: 0,
			entries: [("", BindingStorage::Local); SMALL_BINDINGS_CAP],
		}
	}

	#[inline]
	fn get(&self, name: &str) -> Option<BindingStorage> {
		match self {
			Self::Small { len, entries } => {
				for &(k, v) in &entries[..*len as usize] {
					if k == name {
						return Some(v);
					}
				}
				None
			}
			Self::Large(map) => map.get(name).copied(),
		}
	}

	#[inline]
	fn insert_if_absent(&mut self, name: &'a str, storage: BindingStorage) {
		match self {
			Self::Small { len, entries } => {
				let n = *len as usize;
				for &(k, _) in &entries[..n] {
					if k == name {
						return;
					}
				}
				if n < SMALL_BINDINGS_CAP {
					entries[n] = (name, storage);
					*len = (n + 1) as u8;
				} else {
					let mut map = FastHashMap::with_capacity_and_hasher(
						SMALL_BINDINGS_CAP * 2,
						BuildHasherDefault::default(),
					);
					for &(k, v) in &entries[..] {
						map.insert(k, v);
					}
					map.insert(name, storage);
					*self = Self::Large(Box::new(map));
				}
			}
			Self::Large(map) => {
				map.entry(name).or_insert(storage);
			}
		}
	}
}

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

struct Scope<'a> {
	kind: ScopeKind,
	parent: u32,
	bindings: ScopeBindings<'a>,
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

struct IdentOccurrence<'a> {
	name: &'a str,
	span: Span,
	scope: u32,
	role: IdentRole,
	needs_leading_semi: bool,
}

struct ThisOccurrence {
	span: Span,
	scope: u32,
	needs_leading_semi: bool,
}

struct HoistedFunction<'a> {
	name: &'a str,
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

fn extract_all_member<'r, 'a>(
	mut expr: &'r Expression<'a>,
) -> Option<(&'r Expression<'a>, bool, bool)> {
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

fn binding_pattern_has_expr(pattern: &BindingPattern<'_>) -> bool {
	match pattern {
		BindingPattern::BindingIdentifier(_) => false,
		BindingPattern::AssignmentPattern(_) => true,
		BindingPattern::ArrayPattern(arr) => {
			arr.elements
				.iter()
				.any(|el| el.as_ref().is_some_and(binding_pattern_has_expr))
				|| arr
					.rest
					.as_ref()
					.is_some_and(|r| binding_pattern_has_expr(&r.argument))
		}
		BindingPattern::ObjectPattern(obj) => {
			obj.properties
				.iter()
				.any(|p| p.computed || binding_pattern_has_expr(&p.value))
				|| obj
					.rest
					.as_ref()
					.is_some_and(|r| binding_pattern_has_expr(&r.argument))
		}
	}
}

fn params_have_expr(params: &FormalParameters<'_>) -> bool {
	params
		.items
		.iter()
		.any(|item| item.initializer.is_some() || binding_pattern_has_expr(&item.pattern))
		|| params
			.rest
			.as_ref()
			.is_some_and(|r| binding_pattern_has_expr(&r.rest.argument))
}

fn is_direct_eval_callee(expr: &Expression<'_>) -> bool {
	matches!(unwrap_parens(expr), Expression::Identifier(id) if id.name.as_str() == "eval")
}

fn unwrap_parens<'r, 'a>(mut expr: &'r Expression<'a>) -> &'r Expression<'a> {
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

struct Analyzer<'a> {
	body: &'a str,
	scopes: Vec<Scope<'a>>,
	current_scope: usize,
	ident_occurrences: Vec<IdentOccurrence<'a>>,
	this_occurrences: Vec<ThisOccurrence>,
	hoisted_functions: Vec<HoistedFunction<'a>>,
	top_var_names: Vec<&'a str>,
	seen_top_var_names: FastHashSet<&'a str>,
	structural_edits: Vec<CompactEdit>,
	escaped_names: Vec<String>,
	pending_asi_start: u32,
	bailout_reason: Option<&'static str>,
	has_reserved_internal_decl: bool,
	is_top_level_stmt: bool,
	depth: u32,
}

impl<'a> Analyzer<'a> {
	fn new(body: &'a str, allow_sloppy: bool, has_top_use_strict: bool) -> Self {
		let is_strict = !allow_sloppy || has_top_use_strict;
		let script_scope = Scope {
			kind: ScopeKind::Script,
			parent: u32::MAX,
			bindings: ScopeBindings::new(),
			is_strict,
			is_this_strict: is_strict,
			has_arguments_binding: false,
		};
		let n = body.len();
		let mut scopes = Vec::with_capacity(if n >= 4096 { (n / 128).max(16) } else { 8 });
		scopes.push(script_scope);
		Self {
			body,
			scopes,
			current_scope: 0,
			ident_occurrences: Vec::with_capacity(if n >= 4096 { (n / 16).max(64) } else { 0 }),
			this_occurrences: Vec::new(),
			hoisted_functions: Vec::new(),
			top_var_names: Vec::new(),
			seen_top_var_names: FastHashSet::default(),
			structural_edits: Vec::new(),
			escaped_names: Vec::new(),
			pending_asi_start: u32::MAX,
			bailout_reason: None,
			has_reserved_internal_decl: false,
			is_top_level_stmt: false,
			depth: 0,
		}
	}

	#[inline]
	fn enter_depth(&mut self) -> bool {
		if self.bailout_reason.is_some() {
			return false;
		}
		if self.depth >= MAX_AST_DEPTH {
			self.bail("max-depth");
			return false;
		}
		self.depth += 1;
		true
	}

	#[inline]
	fn exit_depth(&mut self) {
		self.depth -= 1;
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
			parent: parent_idx as u32,
			bindings: ScopeBindings::new(),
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
		let parent = self.scopes[self.current_scope].parent;
		if parent != u32::MAX {
			self.current_scope = parent as usize;
		}
	}

	fn nearest_var_scope(&self, scope_id: usize) -> usize {
		let mut id = scope_id;
		loop {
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
			let parent = self.scopes[id].parent;
			if parent == u32::MAX {
				return 0;
			}
			id = parent as usize;
		}
	}

	#[inline]
	fn has_asi_guard(&self, offset: u32) -> bool {
		self.pending_asi_start == offset
	}

	fn bind_name(&mut self, scope_id: usize, name: &'a str, storage: BindingStorage) {
		if is_reserved_internal_name(name) {
			self.has_reserved_internal_decl = true;
		}
		self.scopes[scope_id].bindings.insert_if_absent(name, storage);
		if storage == BindingStorage::Var && self.seen_top_var_names.insert(name) {
			self.top_var_names.push(name);
		}
	}

	#[inline]
	fn record_ident(&mut self, name: &'a str, span: Span, scope: usize, role: IdentRole, needs_leading_semi: bool) {
		self.ident_occurrences.push(IdentOccurrence {
			name,
			span,
			scope: scope as u32,
			role,
			needs_leading_semi,
		});
	}

	fn walk_statement_list(&mut self, stmts: &[Statement<'a>], top_level: bool) {
		let bytes = self.body.as_bytes();
		let saved_asi = self.pending_asi_start;
		for (i, stmt) in stmts.iter().enumerate() {
			if self.bailout_reason.is_some() {
				break;
			}
			self.pending_asi_start = if i > 0 && prev_stmt_can_attach_asi(&stmts[i - 1], bytes) {
				stmt.span().start
			} else {
				u32::MAX
			};
			let prev_top = self.is_top_level_stmt;
			self.is_top_level_stmt = top_level;
			self.visit_statement(stmt);
			self.is_top_level_stmt = prev_top;
		}
		self.pending_asi_start = saved_asi;
	}

	fn walk_binding_pattern(
		&mut self,
		pattern: &BindingPattern<'a>,
		target_scope: usize,
		storage: BindingStorage,
		top_target_role: Option<TopTargetRole>,
	) {
		if !self.enter_depth() {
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
		self.exit_depth();
	}

	fn walk_formal_parameters(&mut self, params: &FormalParameters<'a>, fn_scope: usize) {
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
		decl: &VariableDeclaration<'a>,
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
							self.structural_edits.push(CompactEdit::replace(
								s.start,
								s.end,
								EditText::Static("void 0"),
							));
						}
					} else {
						// Uninitialized top-level `let x;`
						let end = d.id.span().end;
						self.structural_edits
							.push(CompactEdit::insert(end, EditText::Static("=void 0"), 1));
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
				self.structural_edits.push(CompactEdit::replace(
					decl.span.start,
					last_end,
					EditText::Static(repl),
				));
			} else {
				let needs_asi_guard = !in_for_header && self.has_asi_guard(decl.span.start);
				let count = decl.declarations.len();
				if !in_for_header && (count > 1 || needs_outer_parens) {
					self.structural_edits.push(CompactEdit::replace(
						decl.span.start,
						first_start,
						EditText::Static(""),
					));
					self.structural_edits.push(CompactEdit::insert(
						first_start,
						EditText::Static(if needs_asi_guard { ";(" } else { "(" }),
						-2,
					));
					self.structural_edits
						.push(CompactEdit::insert(last_end, EditText::Static(")"), 2));
				} else {
					let starts_with_bracket = matches!(first_decl.id, BindingPattern::ArrayPattern(_));
					let kw_repl = if needs_asi_guard && starts_with_bracket {
						";"
					} else {
						""
					};
					self.structural_edits.push(CompactEdit::replace(
						decl.span.start,
						first_start,
						EditText::Static(kw_repl),
					));
				}
			}

			if is_top_level && !in_for_header && !has_semi && !drop_whole_var_stmt {
				let _ = role;
				self.structural_edits
					.push(CompactEdit::insert(last_end, EditText::Static(";"), 3));
			}
		}
	}

	fn walk_function_node(&mut self, func: &Function<'a>, is_decl: bool, is_top_level: bool) {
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
		if self.bailout_reason.is_some() {
			self.pop_scope();
			return;
		}

		if let Some(body) = &func.body {
			// Per ECMA-262, functions with parameter expressions (defaults or
			// computed destructuring keys) have a separate body var scope so
			// body `var` declarations do not shadow outer refs in parameters.
			let split_body_scope = params_have_expr(&func.params);
			let body_scope = if split_body_scope {
				self.push_scope(ScopeKind::Function, None)
			} else {
				fn_scope
			};
			if has_use_strict_directive(&body.directives) {
				self.scopes[body_scope].is_strict = true;
				self.scopes[body_scope].is_this_strict = true;
			}
			self.walk_statement_list(&body.statements, false);
			if split_body_scope {
				self.pop_scope();
			}
		}
		self.pop_scope();

		if is_decl && is_top_level {
			if let Some(id) = &func.id {
				self.hoisted_functions.push(HoistedFunction {
					name: id.name.as_str(),
					start: func.span.start,
					end: func.span.end,
				});
			}
		}
	}

	fn walk_class_node(&mut self, cls: &Class<'a>, is_decl: bool, is_top_level: bool) {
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
					if self.bailout_reason.is_some() {
						self.pop_scope();
						break;
					}
					if let Some(body) = &m.value.body {
						let split_body_scope = params_have_expr(&m.value.params);
						let body_scope = if split_body_scope {
							self.push_scope(ScopeKind::Method, None)
						} else {
							method_scope
						};
						if has_use_strict_directive(&body.directives) {
							self.scopes[body_scope].is_strict = true;
							self.scopes[body_scope].is_this_strict = true;
						}
						self.walk_statement_list(&body.statements, false);
						if split_body_scope {
							self.pop_scope();
						}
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
				let nref = NameRef::from_span(self.body, id.name.as_str(), id.span, &mut self.escaped_names);
				self.structural_edits.push(CompactEdit::insert(
					cls.span.start,
					EditText::ClassAssign(nref),
					-1,
				));
				if !is_next_non_ws_semicolon(self.body.as_bytes(), cls.span.end) {
					self.structural_edits
						.push(CompactEdit::insert(cls.span.end, EditText::Static(";"), -5));
				}
			}
		}
	}

	fn walk_assignment_target(&mut self, target: &AssignmentTarget<'a>) {
		if !self.enter_depth() {
			return;
		}
		match target {
			AssignmentTarget::AssignmentTargetIdentifier(id) => {
				let needs_semi = self.has_asi_guard(id.span.start);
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
		self.exit_depth();
	}

	fn walk_assignment_target_maybe_default(&mut self, target: &AssignmentTargetMaybeDefault<'a>) {
		if !self.enter_depth() {
			return;
		}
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
		self.exit_depth();
	}

	fn walk_simple_assignment_target(&mut self, target: &SimpleAssignmentTarget<'a>) {
		match target {
			SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
				let needs_semi = self.has_asi_guard(id.span.start);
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
	fn handle_call_expression(&mut self, call: &CallExpression<'a>) {
		if !call.optional && is_direct_eval_callee(&call.callee) {
			self.bail("direct-eval");
			return;
		}
		if let Expression::Identifier(id) = unwrap_parens(&call.callee) {
			let needs_semi = self.has_asi_guard(id.span.start);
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

impl<'a> Visit<'a> for Analyzer<'a> {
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
		if !self.enter_depth() {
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
					if self.bailout_reason.is_some() {
						self.pop_scope();
						self.exit_depth();
						return;
					}
					// Per ECMA-262 14.15.2, the catch block creates a child lexical
					// environment so body `let`/`const`/`class`/`function` bindings do
					// not shadow outer refs inside catch parameter expressions.
					let split_body = handler
						.param
						.as_ref()
						.is_some_and(|p| binding_pattern_has_expr(&p.pattern));
					if split_body {
						self.push_scope(ScopeKind::Block, None);
					}
					self.walk_statement_list(&handler.body.body, false);
					if split_body {
						self.pop_scope();
					}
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
		self.exit_depth();
	}

	fn visit_expression(&mut self, expr: &Expression<'a>) {
		if !self.enter_depth() {
			return;
		}
		self.visit_expression_inner(expr);
		self.exit_depth();
	}
}

impl<'a> Analyzer<'a> {
	fn visit_expression_inner(&mut self, expr: &Expression<'a>) {
		match expr {
			Expression::Identifier(id) => {
				let needs_semi = self.has_asi_guard(id.span.start);
				self.record_ident(id.name.as_str(), id.span, self.current_scope, IdentRole::Ref, needs_semi);
			}
			Expression::ThisExpression(te) => {
				let needs_semi = self.has_asi_guard(te.span.start);
				self.this_occurrences.push(ThisOccurrence {
					span: te.span,
					scope: self.current_scope as u32,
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
						let split_body_scope = params_have_expr(&arrow.params);
						let body_scope = if split_body_scope {
							self.push_scope(ScopeKind::Arrow, None)
						} else {
							arrow_scope
						};
						if has_use_strict_directive(&body.directives) {
							self.scopes[body_scope].is_strict = true;
							// Note: arrow preserves parent's `is_this_strict`!
						}
						self.walk_statement_list(&body.statements, false);
						if split_body_scope {
							self.pop_scope();
						}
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
					let needs_semi = self.has_asi_guard(id.span.start);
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
							self.structural_edits.push(CompactEdit::replace(
								typeof_end,
								obj_span.start,
								EditText::Static(prefix),
							));
							self.structural_edits.push(CompactEdit::replace(
								obj_span.end,
								ue.span.end,
								EditText::Static("))"),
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

#[inline]
fn resolve_name_target(
	scopes: &[Scope<'_>],
	body: &str,
	name: &str,
	span: Span,
	scope_id: usize,
	escaped: &mut Vec<String>,
) -> Option<ResolvedTarget> {
	let mut id = scope_id;
	loop {
		let s = &scopes[id];
		if name == "arguments" && s.has_arguments_binding {
			return None;
		}
		if let Some(binding) = s.bindings.get(name) {
			return match binding {
				BindingStorage::Local => None,
				BindingStorage::Var => Some(ResolvedTarget::Env(NameRef::from_span(body, name, span, escaped))),
				BindingStorage::Lex => Some(ResolvedTarget::Lex(NameRef::from_span(body, name, span, escaped))),
			};
		}
		if s.parent == u32::MAX {
			break;
		}
		id = s.parent as usize;
	}
	let nref = NameRef::from_span(body, name, span, escaped);
	if matches!(name, "globalThis" | "self" | "window") {
		Some(ResolvedTarget::Env(nref))
	} else {
		Some(ResolvedTarget::FreeChecked(nref))
	}
}

pub fn lower_compartment_script(code: &str, allow_sloppy: bool) -> LowerResult {
	let has_trailer = code.ends_with(CLASSIC_TRAILER);
	let body = if has_trailer {
		&code[..code.len() - CLASSIC_TRAILER.len()]
	} else {
		code
	};

	let (has_top_use_strict, directive_end_offset, hoist_prefix, body_edits, escaped_names) = {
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
		let mut escaped_names = analyzer.escaped_names;

		for occ in &analyzer.ident_occurrences {
			let start = occ.span.start;
			let end = occ.span.end;
			match occ.role {
				IdentRole::TopVarTarget => {
					let nref = NameRef::from_span(body, occ.name, occ.span, &mut escaped_names);
					all_edits.push(CompactEdit::replace(start, end, EditText::TopVar(nref)));
					continue;
				}
				IdentRole::TopVarShorthand => {
					let nref = NameRef::from_span(body, occ.name, occ.span, &mut escaped_names);
					all_edits.push(CompactEdit::replace(start, end, EditText::TopVarShorthand(nref)));
					continue;
				}
				IdentRole::TopLexTarget => {
					let nref = NameRef::from_span(body, occ.name, occ.span, &mut escaped_names);
					all_edits.push(CompactEdit::replace(start, end, EditText::TopLex(nref)));
					continue;
				}
				IdentRole::TopLexShorthand => {
					let nref = NameRef::from_span(body, occ.name, occ.span, &mut escaped_names);
					all_edits.push(CompactEdit::replace(start, end, EditText::TopLexShorthand(nref)));
					continue;
				}
				_ => {}
			}

			let scope_id = occ.scope as usize;
			let Some(target) = resolve_name_target(
				&analyzer.scopes,
				body,
				occ.name,
				occ.span,
				scope_id,
				&mut escaped_names,
			) else {
				continue;
			};

			if occ.role == IdentRole::DeleteTarget && (!allow_sloppy || analyzer.scopes[scope_id].is_strict) {
				return LowerResult::Bailout("delete-unqualified");
			}

			let is_return_tail_start = return_tail.is_some_and(|rt| start == rt.start);
			match occ.role {
				IdentRole::ShorthandProp => {
					let key_ref = NameRef::from_span(body, occ.name, occ.span, &mut escaped_names);
					all_edits.push(CompactEdit::replace(
						start,
						end,
						EditText::Target {
							target,
							shorthand_key: Some(key_ref),
							call_callee: false,
							leading_semi: false,
						},
					));
				}
				IdentRole::CallCallee => {
					let emit_semi = occ.needs_leading_semi && !is_return_tail_start;
					all_edits.push(CompactEdit::replace(
						start,
						end,
						EditText::Target {
							target,
							shorthand_key: None,
							call_callee: true,
							leading_semi: emit_semi,
						},
					));
				}
				IdentRole::Ref | IdentRole::DeleteTarget => {
					let emit_semi = occ.needs_leading_semi && target.starts_with_paren() && !is_return_tail_start;
					all_edits.push(CompactEdit::replace(
						start,
						end,
						EditText::Target {
							target,
							shorthand_key: None,
							call_callee: false,
							leading_semi: emit_semi,
						},
					));
				}
				IdentRole::TopVarTarget
				| IdentRole::TopVarShorthand
				| IdentRole::TopLexTarget
				| IdentRole::TopLexShorthand => unreachable!(),
			}
		}

		for th in &analyzer.this_occurrences {
			if analyzer.scopes[th.scope as usize].is_this_strict {
				continue;
			}
			let is_return_tail_start = return_tail.is_some_and(|rt| th.span.start == rt.start);
			let emit_semi = th.needs_leading_semi && !is_return_tail_start;
			let text = if emit_semi {
				";(__vdom_this__(this))"
			} else {
				"(__vdom_this__(this))"
			};
			all_edits.push(CompactEdit::replace(
				th.span.start,
				th.span.end,
				EditText::Static(text),
			));
		}

		if let Some(rt) = return_tail {
			all_edits.push(CompactEdit::insert(rt.start, EditText::Static("return ("), -10));
			all_edits.push(CompactEdit::insert(rt.end, EditText::Static(")"), 10));
		}

		let hoisted = analyzer.hoisted_functions;
		let mut hoist_prefix = String::new();
		let body_edits = if hoisted.is_empty() {
			all_edits
		} else {
			let mut hoisted_edits: Vec<Vec<CompactEdit>> = vec![Vec::new(); hoisted.len()];
			let mut body_edits: Vec<CompactEdit> = Vec::with_capacity(all_edits.len() + hoisted.len());

			for edit in all_edits {
				let idx = hoisted.partition_point(|hf| hf.end <= edit.start);
				if idx < hoisted.len() && edit.start >= hoisted[idx].start && edit.end <= hoisted[idx].end {
					hoisted_edits[idx].push(edit);
				} else {
					body_edits.push(edit);
				}
			}

			for hf in &hoisted {
				body_edits.push(CompactEdit::replace(hf.start, hf.end, EditText::Static(";")));
			}

			for (hf, edits_for_fn) in hoisted.iter().zip(hoisted_edits.into_iter()) {
				hoist_prefix.push_str("__vdom_env__.");
				hoist_prefix.push_str(hf.name);
				hoist_prefix.push('=');
				if apply_compact_edits_into(
					body,
					&escaped_names,
					hf.start,
					hf.end,
					edits_for_fn,
					&[],
					&mut hoist_prefix,
				)
				.is_err()
				{
					return LowerResult::Bailout("edit-conflict");
				}
				hoist_prefix.push(';');
			}
			body_edits
		};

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

		(has_top_use_strict, directive_end_offset, hoist_prefix, body_edits, escaped_names)
	};

	// `allocator`, `ret`, and `analyzer` are now completely dropped before allocating
	// the output string in `apply_compact_edits`, allowing WASM linear memory reuse.
	let directive_prefix = &body[..directive_end_offset as usize];
	let strict_inject = if !allow_sloppy && !has_top_use_strict {
		"'use strict';\n"
	} else {
		""
	};

	let rendered_body = match apply_compact_edits(
		body,
		&escaped_names,
		directive_end_offset,
		body.len() as u32,
		body_edits,
		&[strict_inject, directive_prefix, &hoist_prefix],
	) {
		Ok(s) => s,
		Err(_) => return LowerResult::Bailout("edit-conflict"),
	};

	LowerResult::Lowered(rendered_body)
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

	#[test]
	fn scope_bindings_promotes_past_small_cap_to_fast_hashmap() {
		let src = "function big(a,b,c,d,e,f,g,h,i,j,k) { var l=1,m=2; return a+b+c+d+e+f+g+h+i+j+k+l+m+freeGlobal; }\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(
			out.contains("return a+b+c+d+e+f+g+h+i+j+k+l+m+('freeGlobal' in __vdom_lex__?__vdom_lex__:__vdom_env__).freeGlobal;"),
			"got: {out}"
		);
	}

	#[test]
	fn handles_unicode_escaped_identifiers_via_escaped_name_ref() {
		let src = "var \\u0061 = 1; \\u0061 + \\u0062;\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(out.contains("(\"a\" in __vdom_env__||(__vdom_env__.a=void 0));"), "got: {out}");
		assert!(out.contains("__vdom_env__.a = 1;"), "got: {out}");
		assert!(out.contains("__vdom_env__.a + ('b' in __vdom_lex__?__vdom_lex__:__vdom_env__).b;"), "got: {out}");
	}

	#[test]
	fn param_expressions_do_not_see_body_var_declarations() {
		let cases = [
			"function f(a = extX) { var extX = 1; return a; }\n;undefined;",
			"function f(g = () => extX) { var extX = 2; return g(); }\n;undefined;",
			"function f({ x = extX } = {}) { var extX = 3; return x; }\n;undefined;",
			"function f({ [extX]: x }) { var extX = 4; return x; }\n;undefined;",
			"const a = (x = extX) => { var extX = 5; return x; };\n;undefined;",
			"class C { m(x = extX) { var extX = 6; return x; } }\n;undefined;",
		];
		for src in cases {
			let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
				panic!("expected lowered for {src}");
			};
			assert!(
				out.contains("('extX' in __vdom_lex__?__vdom_lex__:__vdom_env__).extX"),
				"param expr must resolve extX against outer env for {src}; got: {out}"
			);
			assert!(
				out.contains("var extX ="),
				"body var extX must remain local for {src}; got: {out}"
			);
		}
		// Self-referencing sibling param still resolves to parameter scope (local).
		let LowerResult::Lowered(sibling) = lower_compartment_script(
			"function f(a = b, b = 1) { return a + b; }\n;undefined;",
			false,
		) else {
			panic!("expected lowered");
		};
		assert!(sibling.contains("function f(a = b, b = 1)"), "got: {sibling}");
	}

	#[test]
	fn catch_param_expressions_do_not_see_catch_body_lexical_declarations() {
		let cases = [
			"try { throw {}; } catch ({ a = extX }) { let extX = 1; a; }\n;undefined;",
			"try { throw {}; } catch ({ a = extX }) { const extX = 2; a; }\n;undefined;",
			"try { throw {}; } catch ({ a = extX }) { class extX {} a; }\n;undefined;",
			"try { throw {}; } catch ({ a = extX }) { function extX() {} a; }\n;undefined;",
			"try { throw {}; } catch ({ [extX]: a }) { let extX = 3; a; }\n;undefined;",
		];
		for src in cases {
			let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
				panic!("expected lowered for {src}");
			};
			assert!(
				out.contains("('extX' in __vdom_lex__?__vdom_lex__:__vdom_env__).extX"),
				"catch param expr must resolve extX against outer env for {src}; got: {out}"
			);
		}
	}

	#[test]
	fn deeply_nested_inputs_bail_out_instead_of_overflowing_stack() {
		let deep_blocks = format!("{}1;{}", "{".repeat(300), "}".repeat(300));
		assert_eq!(lower_compartment_script(&deep_blocks, false), LowerResult::Bailout("max-depth"));

		let deep_parens = format!("{}1{}", "(".repeat(300), ")".repeat(300));
		assert_eq!(lower_compartment_script(&deep_parens, false), LowerResult::Bailout("max-depth"));

		let deep_pattern = format!("function f({}x{}) {{}}", "[".repeat(300), "]".repeat(300));
		assert_eq!(lower_compartment_script(&deep_pattern, false), LowerResult::Bailout("max-depth"));

		let deep_assign = format!("{}x{} = 1;", "[".repeat(300), "]".repeat(300));
		assert_eq!(lower_compartment_script(&deep_assign, false), LowerResult::Bailout("max-depth"));
	}

	#[test]
	fn adversarial_js_token_soup_fuzz_does_not_panic() {
		const TOKENS: &[&str] = &[
			"var ", "let ", "const ", "function ", "class ", "if(", "else ", "for(", "while(",
			"try{", "}catch(e){", "}finally{", "switch(", "with(", "eval(", "import ", "export ",
			"import.meta", "typeof ", "document.all", "delete ", "this", "arguments", "return ",
			"a", "b", "x", "{", "}", "(", ")", "[", "]", ";", ",", "=", "=>", "?.", ".", ":",
			"\"", "'", "`", "\\", "/", "/*", "*/", "\n", " ",
		];
		let mut state: u32 = 0x1029_3847;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut src = String::with_capacity(256);
		for _ in 0..800 {
			src.clear();
			let count = (next() % 18) + 1;
			for _ in 0..count {
				src.push_str(TOKENS[(next() as usize) % TOKENS.len()]);
			}
			let allow_sloppy = (next() & 1) != 0;
			let _ = lower_compartment_script(&src, allow_sloppy);
		}
	}

	#[test]
	fn lowers_minified_webpack_regex_asi_logical_assign_and_static_block() {
		let cases = [
			"function f() { return /a\\/b/gi.test(\"a/b\"); }",
			"var t = typeof /x/;",
			"var b = \"a\" in /z/;",
			"var r = 0; var a = 1, b = 2;\na\n++b;\nr = a + b;",
			"function g() { return\n/abc/g.test(\"abc\"); }",
			"!function(e){var t={};function n(r){if(t[r])return t[r].exports;var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),o.l=!0,o.exports}n.m=e,n.c=t}([function(e,t){e.exports=1}]);",
			"var r = null; let x = null; x ??= 1; x ||= 2; x &&= 3; r = x;",
			"class C { static x = 1; static { this.x += 2; } }",
			"const n = 1_000_000; const h = 0xff_00;",
		];
		for src in cases {
			match lower_compartment_script(src, false) {
				LowerResult::Lowered(out) => {
					assert!(!out.is_empty(), "empty lowered output for {src}");
				}
				other => panic!("expected Lowered for {src}, got {other:?}"),
			}
		}
	}

	#[test]
	fn handles_utf8_bom_strings_and_comment_markers_in_regex_or_strings() {
		let cases = [
			"\u{FEFF}var s = \"/* not a comment */ 🎉 中文\";",
			"var r = /\\/\\* not a comment \\*\\//g;",
			"var 日本語 = \"ok\"; var t = 日本語;",
		];
		for src in cases {
			match lower_compartment_script(src, false) {
				LowerResult::Lowered(out) => {
					assert!(!out.is_empty(), "empty lowered output for {src}");
				}
				other => panic!("expected Lowered for {src}, got {other:?}"),
			}
		}
	}

	#[test]
	fn lowers_private_fields_numeric_sep_logical_assign_and_yield_star() {
		let cases = [
			"class P { #v = 1_000; get(o) { return o?.#v ?? 0; } }",
			"function* g() { yield* [1, 2, 3]; }",
			"var r = 0; let a = 0; a ||= 5; a &&= 6; a ??= 7; r = a;",
		];
		for src in cases {
			match lower_compartment_script(src, false) {
				LowerResult::Lowered(out) => {
					assert!(!out.is_empty(), "empty lowered output for {src}");
				}
				other => panic!("expected Lowered for {src}, got {other:?}"),
			}
		}
	}

	#[test]
	fn lowers_template_literals_destructuring_and_async_arrows() {
		let cases = [
			"var x = `a${`b${1 + 2}`}c`;",
			"var { a = 1, ...rest } = { a: 2, b: 3 };",
			"var [first, ...tail] = [10, 20, 30];",
			"var f = async (p) => await p;",
		];
		for src in cases {
			match lower_compartment_script(src, false) {
				LowerResult::Lowered(out) => {
					assert!(!out.is_empty(), "empty lowered output for {src}");
				}
				other => panic!("expected Lowered for {src}, got {other:?}"),
			}
		}
	}

	#[test]
	fn deterministic_240_generated_programs_do_not_panic() {
		let mut state: u32 = 0x1357_9bdf;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 17) + 1;
			let programs = [
				format!("class C{i} {{ #x = {a}; m(o) {{ return o?.#x ?? {b}; }} }}"),
				format!("var fn{i} = ({{ p = {a}, ...r }}) => p + {b};"),
				format!("var s{i} = `head-${{`mid-${{{a} + {b}}}`}}-tail`;"),
				format!("var af{i} = async (q) => (await q) + {a};"),
				format!("var r{i} = 0; try {{ r{i} = {a}; }} finally {{ r{i} += {b}; }}"),
				format!("var r{i} = 0;\nvar a{i} = {a}, b{i} = {b}\na{i}\n++b{i}\nr{i} = a{i} + b{i}"),
				format!("var \\u0061{i} = {a}; var t{i} = \\u0061{i} + {b};"),
				format!("var o{i} = null; var v{i} = o{i}?.a?.b?.() ?? ({a} + {b});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 240);
		assert!(lowered > 180, "expected most generated programs to lower, got {lowered}/240");
	}

	#[test]
	fn deterministic_240_expression_lowering_fuzz() {
		let mut state: u32 = 0xfeed_face;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let unaries = ["!", "~", "-", "+", "typeof ", "void "];
		let binops = ["+", "-", "*", "/", "%", "**", "??", "&&", "||"];
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..40 {
			let a = (next() % 17) + 1;
			let b = (next() % 11) + 1;
			let u = unaries[(next() as usize) % unaries.len()];
			let op = binops[(next() as usize) % binops.len()];
			let exprs = [
				format!("var r{i} = ({u}{a}) {op} ({b});"),
				format!("var o{i} = null; var r{i} = o{i}?.a?.[{a}]?.({b}) ?? {a};"),
				format!("var [x{i} = {a}, y{i} = {b}] = [{b}, {a}];"),
				format!("var {{ k{i}: v{i} = {a} ** 2 }} = {{}};"),
				format!("var r{i} = 0; let m{i} = {a}; m{i} ||= {b}; m{i} &&= {a}; m{i} ??= {b}; r{i} = m{i};"),
				format!("var r{i} = {a} > {b} ? ({u}{a}) : ({b} ** 2);"),
			];
			for (idx, src) in exprs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 240);
		assert!(lowered > 180, "expected most expressions to lower, got {lowered}/240");
	}

	#[test]
	fn deterministic_200_class_static_private_catch_fuzz() {
		let mut state: u32 = 0x55aa_1234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 29) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class S{i} {{ static v = {a}; static {{ var t = {b}; this.v += t; }} }}"),
				format!("class P{i} {{ #p = {a}; get(o) {{ return o?.#p ?? {b}; }} }}"),
				format!("var r{i} = 0; try {{ throw {a}; }} catch (e{i}) {{ let inner = {b}; r{i} = e{i} + inner; }}"),
				format!("var K{i} = class Self{i} {{ m() {{ return Self{i}; }} value = {a} + {b}; }};"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most class/catch programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_eval_import_strict_sloppy_this_fuzz() {
		let mut state: u32 = 0x243f_6a88;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 23) + 1;
			let programs = [
				format!("var r{i} = (0, eval)('{a}'); var p{i} = import('./m{i}.js');"),
				format!("var u{i} = import.meta.url;"),
				format!("'use strict'; function st{i}() {{ return this; }} st{i}();"),
				format!("function sl{i}() {{ return this; }} sl{i}({a});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert_ne!(idx, 1, "expected import.meta to bail out on {i}");
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert_eq!(lowered, 150);
	}

	#[test]
	fn deterministic_200_arrow_gen_for_await_opt_nullish_fuzz() {
		let mut state: u32 = 0x6064_2e25;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("var f{i} = (o) => o?.a?.[{a}] ?? (o?.b?.({b}) ?? {a});"),
				format!("function* g{i}() {{ yield {a}; yield* [{b}, {a} + {b}]; }}"),
				format!("async function* ag{i}(p) {{ yield await p; return {a} + {b}; }}"),
				format!("async function fa{i}(it) {{ var s = {a}; for await (const x of it) {{ s += x; }} return s + {b}; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_tagged_template_regex_computed_unicode_fuzz() {
		let mut state: u32 = 0x5f37_59df;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 17) + 1;
			let b = (next() % 11) + 1;
			let programs = [
				format!("function tag{i}(s, v) {{ return s[0] + v; }} var t{i} = tag{i}`a${{{a} + {b}}}b`;"),
				format!("var re{i} = /[a/b]+_{a}/gi; var ok{i} = re{i}.test('a/b_{a}');"),
				format!("var k{i} = 'p{b}'; var obj{i} = {{ [k{i}]: {a}, ['q' + {b}]: {b} }};"),
				format!("var \\u0078{i} = {a}; var \\u0079{i} = \\u0078{i} * {b};"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_destructuring_rest_spread_shorthand_fuzz() {
		let mut state: u32 = 0x9e37_79b9;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("var {{ x{i} = {a}, y{i}: renamed{i} = {b}, ...rest{i} }} = {{ y{i}: {a}, z: {b} }};"),
				format!("var [p{i} = {a}, , q{i} = {b}, ...tail{i}] = [{b}, {a}, {a} + {b}];"),
				format!("var a{i} = [{a}, {b}]; var b{i} = [0, ...a{i}, {a}]; var o{i} = {{ ...{{ k: {b} }}, a{i}, b{i} }};"),
				format!("var v{i} = {a}; var m{i} = {{ v{i}, get g() {{ return this.v{i} + {b}; }}, add(n = {b}) {{ return this.v{i} + n; }} }};"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_switch_label_dowhile_forin_forof_with_fuzz() {
		let mut state: u32 = 0xa5a5_5a5a;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 17) + 1;
			let b = (next() % 11) + 1;
			let programs = [
				format!("function sw{i}(x) {{ var r = 0; switch (x) {{ case {a}: r = {b}; break; case {b}: r += 1; default: r += {a}; }} return r; }}"),
				format!("function dw{i}() {{ var n = 0; lbl: do {{ n += {b}; if (n > {a}) break lbl; }} while (n < {a} + {b}); return n; }}"),
				format!("function fi{i}(o, it) {{ var s = 0; for (var k in o) {{ s += k.length; }} for (var v of it) {{ s += v + {a}; }} return s; }}"),
				format!("with ({{ x: {a} }}) {{ var w{i} = x + {b}; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_class_extends_super_static_private_computed_fuzz() {
		let mut state: u32 = 0x1357_9bdf;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class B{i} {{ constructor(x) {{ this.x = x; }} m() {{ return this.x + {a}; }} }} class D{i} extends B{i} {{ m() {{ return super.m() + {b}; }} }}"),
				format!("class S{i} {{ static v = {a}; static get k() {{ return S{i}.v + {b}; }} }}"),
				format!("class P{i} {{ #n = {a}; #inc(d) {{ this.#n += d; return this.#n; }} run() {{ return this.#inc({b}); }} }}"),
				format!("var k{i} = 'f{a}'; class C{i} {{ [k{i}]() {{ return {a} + {b}; }} ['g' + {b}]() {{ return {b}; }} }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_async_await_promise_try_catch_arrow_fuzz() {
		let mut state: u32 = 0x51ed_270b;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("async function aa{i}(p) {{ try {{ return (await p) + {a}; }} catch (e) {{ return {b}; }} }}"),
				format!("function pc{i}(p) {{ return p.then((x) => x + {a}).catch(() => {b}).finally(() => {{}}); }}"),
				format!("var ar{i} = (x, y = {a}) => ({{ sum: x + y + {b}, ok: x > {b} }});"),
				format!("async function sq{i}(f) {{ var v = await f({a}); return v ? v + {b} : {a}; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_static_block_bigint_regex_label_fuzz() {
		let mut state: u32 = 0x7f4a_7c15;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class Sb{i} {{ static v = {a}; static {{ this.v += {b}; }} }}"),
				format!("function bi{i}({{ x = {a}n }} = {{}}) {{ return (x?.toString?.() ?? '{b}') + ({a}n + {b}n); }}"),
				format!("var rx{i} = /a[{a}-{b}]\\d+/gimsu; var m{i} = rx{i}.test('a{a}1');"),
				format!("function lp{i}() {{ var s = 0; out: for (var k = 0; k < {b}; k++) {{ if (k === 1) continue out; if (k > {a}) break out; s += k; }} return s; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 150, "expected most programs to lower, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_async_gen_import_meta_logassign_private_fuzz() {
		let mut state: u32 = 0x1f83_d9ab;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("async function* ag{i}(it) {{ for await (const x of it) {{ yield x + {a}_{b}; }} }}"),
				format!("function im{i}() {{ return {i} % 2 === 0 ? import('./m_{a}.js') : import.meta.url; }}"),
				format!("function la{i}(o) {{ o.a &&= {a}; o.b ||= {b}; o.c ??= {a}_{b}; return o; }}"),
				format!("class Pf{i} {{ #v = {a}_{b}; get() {{ return this.#v; }} }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}
	#[test]
	fn deterministic_200_class_accessor_opt_call_tag_unicode_fuzz() {
		let mut state: u32 = 0x2c1b_3c6d;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class Ac{i} {{ get v() {{ return {a}; }} set v(n) {{ this._v = n + {b}; }} ['m' + {a}]() {{ return this._v; }} }}"),
				format!("function oc{i}(o) {{ return o?.fn?.({a}) ?? (o?.arr?.[{b}] ?? {a}); }}"),
				format!("function tg{i}(s, v) {{ return s[0] + v; }} var r{i} = tg{i}`val=${{{a} + {b}}}!`;"),
				format!("var café{i} = {a}; var λ{i} = café{i} + {b};"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_switch_try_label_destructure_bigint_fuzz() {
		let mut state: u32 = 0x85eb_ca6b;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sf{i}(x) {{ var s = 0; switch (x % 3) {{ case 0: s += {a}; case 1: s += {b}; break; default: s += 1; }} return s; }}"),
				format!("function tl{i}() {{ var r = 0; out: try {{ for (var k = 0; k < 4; k++) {{ if (k === 2) break out; r += {a}; }} }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
				format!("var {{ a{i} = {a}, ...rest{i} }} = {{ b: {b} }}; var [p{i} = {b}, ...tail{i}] = [...[{a}, {b}]];"),
				format!("var n{i} = {a}_{b}n + {b}n; var m{i} = {a}_{b};"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_static_private_async_gen_import_labeled_try_fuzz() {
		let mut state: u32 = 0x4b1d_7e2a;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class St{i} {{ static x = {a}; static {{ this.x += {b}; }} #m() {{ return {a}; }} run() {{ return this.#m(); }} }}"),
				format!("async function* gen{i}(it) {{ for await (const v of it) {{ yield v + {a}; }} return {b}; }}"),
				format!("function imp{i}() {{ return import('./mod_{a}_{b}.js'); }}"),
				format!("function lt{i}() {{ var r = 0; lbl: try {{ r += {a}; if (r > 0) break lbl; }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave203_kitchen_sink_fuzz() {
		let mut state: u32 = 0x2030_0203;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class W2{i} {{ #v = {a}; static {{ void 0; }} get v() {{ return this.#v; }} set v(n) {{ this.#v = n + {b}; }} }}"),
				format!("async function aw{i}(p) {{ return (await p)?.x ?? {a}; }} function* gn{i}() {{ yield {b}; }}"),
				format!("var {{ p{i} = {a}, q{i} = {b} }} = {{ p{i}: {b} }}; var r{i} = (p{i}?.toString?.() ?? '{a}');"),
				format!("function lf{i}() {{ var s = {a}; l: try {{ s += {b}; break l; }} catch (e) {{ s = 0; }} finally {{ s += 1; }} return s; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave209_control_closure_destructure_empty_fuzz() {
		let mut state: u32 = 0x2090_0209;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function c{i}(x = {a}, ...rest) {{ return () => x + rest.length + {b}; }}"),
				format!("function t{i}() {{ var s = 0; out: for (var k = 0; k < 4; k++) {{ try {{ if (k === 1) continue out; s += {a}; if (k === 2) break out; }} catch (e) {{ s = {b}; }} finally {{ s += 1; }} }} return s; }}"),
				format!("var {{ d{i} = {a} }} = {{}}; var v{i} = (d{i}?.toString?.() ?? '{b}');"),
				format!("function empty{i}() {{}} if (false) {{}} else {{ ; }}"),
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave215_defaults_asi_class_bigint_try_malformed_fuzz() {
		let mut state: u32 = 0x2150_0215;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function df{i}(x = globalThis.v ?? {a}, y = x + {b}) {{ var z = {a}\n(this?.id ?? globalThis).toString(); return y + z.length; }}"),
				format!("class W15_{i} {{ #p = {a}; static {{ this.s = {b}; }} get p() {{ return this.#p; }} }} var bi{i} = {a}n + {b}n; var re{i} = /x{a}/gi;"),
				format!("function lt{i}() {{ var s = {a}; lbl: try {{ for (var k = 0; k < 3; k++) {{ if (k === 1) break lbl; s += {b}; }} }} finally {{ s += 1; }} return s; }}"),
				if i % 5 == 0 {
					format!("function bad{i}(x = {{ {{ /* unterm")
				} else {
					format!("function ok{i}() {{ return ({a}n + {b}n).toString(); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave221_control_closure_class_bigint_try_malformed_fuzz() {
		let mut state: u32 = 0x2210_0221;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function cf{i}(x = {a}, ...rest) {{ var s = 0; for (var k = 0; k < 3; k++) {{ if (k === 1) continue; s += (() => x + rest.length + {b})(); }} return s; }}"),
				format!("class W21_{i} {{ #v = {a}; static {{ this.k = {b}; }} get v() {{ return this.#v; }} }} var m{i} = `b=${{{a}n + {b}n}}:${{/y{a}/i.test('Y{a}')}}`;"),
				format!("function tl{i}() {{ var r = 0; out: try {{ for (var j = 0; j < 2; j++) {{ if (j === 1) break out; r += {a}; }} }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
				if i % 4 == 0 {
					format!("function mal{i}(a = [{{ /* eof")
				} else {
					format!("function ok21_{i}() {{ return {a}n * {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave227_control_closure_class_bigint_try_malformed_fuzz() {
		let mut state: u32 = 0x2270_0227;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function cf27_{i}(x = {a}, ...rest) {{ var s = 0; for (var k = 0; k < 3; k++) {{ if (k === 1) continue; s += (() => x + rest.length + {b})(); }} return s; }}"),
				format!("class W27_{i} {{ #v = {a}; static {{ this.k = {b}; }} get v() {{ return this.#v; }} }} var m27_{i} = `b=${{{a}n + {b}n}}:${{/z{a}/i.test('Z{a}')}}`;"),
				format!("function tl27_{i}() {{ var r = 0; out: try {{ for (var j = 0; j < 2; j++) {{ if (j === 1) break out; r += {a}; }} }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
				if i % 4 == 0 {
					format!("function mal27_{i}(a = [{{ /* eof")
				} else {
					format!("function ok27_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave233_control_closure_class_bigint_try_malformed_fuzz() {
		let mut state: u32 = 0x2330_0233;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function cf33_{i}(x = {a}, ...rest) {{ var s = 0; for (var k = 0; k < 3; k++) {{ if (k === 1) continue; s += (() => x + rest.length + {b})(); }} return s; }}"),
				format!("class W33_{i} {{ #v = {a}; static {{ this.k = {b}; }} get v() {{ return this.#v; }} }} var m33_{i} = `b=${{{a}n + {b}n}}:${{/w{a}/i.test('W{a}')}}`;"),
				format!("function tl33_{i}() {{ var r = 0; out: try {{ for (var j = 0; j < 2; j++) {{ if (j === 1) break out; r += {a}; }} }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
				if i % 4 == 0 {
					format!("function mal33_{i}(a = [{{ /* eof")
				} else {
					format!("function ok33_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave239_control_closure_class_bigint_try_malformed_fuzz() {
		let mut state: u32 = 0x2390_0239;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function cf39_{i}(x = {a}, ...rest) {{ var s = 0; for (var k = 0; k < 3; k++) {{ if (k === 1) continue; s += (() => x + rest.length + {b})(); }} return s; }}"),
				format!("class W39_{i} {{ #v = {a}; static {{ this.k = {b}; }} get v() {{ return this.#v; }} }} var m39_{i} = `b=${{{a}n + {b}n}}:${{/v{a}/i.test('V{a}')}}`;"),
				format!("function tl39_{i}() {{ var r = 0; out: try {{ for (var j = 0; j < 2; j++) {{ if (j === 1) break out; r += {a}; }} }} catch (e) {{ r = {b}; }} finally {{ r += 1; }} return r; }}"),
				if i % 4 == 0 {
					format!("function mal39_{i}(a = [{{ /* eof")
				} else {
					format!("function ok39_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave245_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2450_0245;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc45_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc45_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u45_{i} = (\\u0061) => \\u0061 + {a}; var c45_{i} = u45_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr45_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok45_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave251_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2510_0251;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc51_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc51_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u51_{i} = (\\u0062) => \\u0062 + {a}; var c51_{i} = u51_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr51_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok51_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave257_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2570_0257;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc57_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc57_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u57_{i} = (\\u0063) => \\u0063 + {a}; var c57_{i} = u57_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr57_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok57_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave263_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2630_0263;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc63_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc63_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u63_{i} = (\\u0064) => \\u0064 + {a}; var c63_{i} = u63_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr63_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok63_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave269_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2690_0269;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc69_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc69_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u69_{i} = (\\u0065) => \\u0065 + {a}; var c69_{i} = u69_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr69_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok69_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave275_scopes_destructure_optchain_unicode_trunc_fuzz() {
		let mut state: u32 = 0x2750_0275;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sc75_{i}(x = {a}) {{ var {{ p = {b}, q = x }} = {{ p: {a} }}; return (() => p + q + x)(); }}"),
				format!("function oc75_{i}(o) {{ return (o?.a?.b?.({a}) ?? {b}) + (o?.arr?.[0] ?? {a}); }}"),
				format!("var u75_{i} = (\\u0066) => \\u0066 + {a}; var c75_{i} = u75_{i}({b});"),
				if i % 4 == 0 {
					format!("function tr75_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("function ok75_{i}() {{ return {a}n + {b}n; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave281_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x2810_0281;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp81_{i}({{ p = {a}, q: [r = {b}] = [] }} = {{}}) {{ return p + r; }}"),
				format!("class P81_{i} {{ #v = {a}; get(o) {{ return this.#v + (o?.k?.({b}) ?? 0); }} }}"),
				format!("async function ag81_{i}(x) {{ return await Promise.resolve(x + {a}); }} function* gn81_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr81_{i}(x = {{ p: [{a}, /* trunc")
				} else {
					format!("var u81_{i} = (\\u0067) => \\u0067 + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave287_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x2870_0287;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp87_{i}({{ m = {a}, n: [s = {b}] = [] }} = {{}}) {{ return m + s; }}"),
				format!("class P87_{i} {{ #w = {a}; get(o) {{ return this.#w + (o?.p?.({b}) ?? 0); }} }}"),
				format!("async function ag87_{i}(y) {{ return await Promise.resolve(y + {a}); }} function* gn87_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr87_{i}(x = {{ q: [{a}, /* trunc")
				} else {
					format!("var u87_{i} = (\\u0068) => \\u0068 + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave293_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x2930_0293;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp93_{i}({{ k = {a}, v: [t = {b}] = [] }} = {{}}) {{ return k + t; }}"),
				format!("class P93_{i} {{ #u = {a}; get(o) {{ return this.#u + (o?.r?.({b}) ?? 0); }} }}"),
				format!("async function ag93_{i}(z) {{ return await Promise.resolve(z + {a}); }} function* gn93_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr93_{i}(x = {{ r: [{a}, /* trunc")
				} else {
					format!("var u93_{i} = (\\u0069) => \\u0069 + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave299_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x2990_0299;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp99_{i}({{ a = {a}, b: [c = {b}] = [] }} = {{}}) {{ return a + c; }}"),
				format!("class P99_{i} {{ #x = {a}; get(o) {{ return this.#x + (o?.s?.({b}) ?? 0); }} }}"),
				format!("async function ag99_{i}(v) {{ return await Promise.resolve(v + {a}); }} function* gn99_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr99_{i}(x = {{ t: [{a}, /* trunc")
				} else {
					format!("var u99_{i} = (\\u006a) => \\u006a + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave305_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x3050_0305;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp105_{i}({{ d = {a}, e: [f = {b}] = [] }} = {{}}) {{ return d + f; }}"),
				format!("class P105_{i} {{ #y = {a}; get(o) {{ return this.#y + (o?.t?.({b}) ?? 0); }} }}"),
				format!("async function ag105_{i}(u) {{ return await Promise.resolve(u + {a}); }} function* gn105_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr105_{i}(x = {{ u: [{a}, /* trunc")
				} else {
					format!("var u105_{i} = (\\u006b) => \\u006b + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave311_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x3110_0311;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp111_{i}({{ g = {a}, h: [j = {b}] = [] }} = {{}}) {{ return g + j; }}"),
				format!("class P111_{i} {{ #z = {a}; get(o) {{ return this.#z + (o?.u?.({b}) ?? 0); }} }}"),
				format!("async function ag111_{i}(w) {{ return await Promise.resolve(w + {a}); }} function* gn111_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr111_{i}(x = {{ v: [{a}, /* trunc")
				} else {
					format!("var u111_{i} = (\\u006c) => \\u006c + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave317_destructure_defaults_gen_async_private_optchain_trunc_fuzz() {
		let mut state: u32 = 0x3170_0317;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function dp117_{i}({{ m = {a}, n: [k = {b}] = [] }} = {{}}) {{ return m + k; }}"),
				format!("class P117_{i} {{ #a = {a}; get(o) {{ return this.#a + (o?.v?.({b}) ?? 0); }} }}"),
				format!("async function ag117_{i}(q) {{ return await Promise.resolve(q + {a}); }} function* gn117_{i}() {{ yield {b}; yield* [{a}]; }}"),
				if i % 4 == 0 {
					format!("function tr117_{i}(x = {{ w: [{a}, /* trunc")
				} else {
					format!("var u117_{i} = (\\u006d) => \\u006d + {a} + {b};")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave323_nested_expr_destructure_optchain_arrow_class_err_fuzz() {
		let mut state: u32 = 0x3230_0323;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function ne123_{i}(o) {{ return ((o?.a?.b?.c ?? {a}) + (({b} + {a}) * 2)) | 0; }}"),
				format!("function ds123_{i}({{ x = {a}, y: [z = {b}] = [] }} = {{}}) {{ return (() => x + z)(); }}"),
				format!("function ls123_{i}(n) {{ var r = 0; for (var j = 0; j < 2; j++) {{ switch ((n + j) % 2) {{ case 0: r += {a}; break; default: r += {b}; }} }} return r; }}"),
				if i % 4 == 0 {
					format!("class Bad123_{i} {{ #v = [{a}, /* unterminated")
				} else {
					format!("class C123_{i} {{ #v = {a}; run() {{ return this.#v + {b}; }} }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave329_switch_try_finally_catch_arrow_private_tpl_err_fuzz() {
		let mut state: u32 = 0x3290_0329;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function tf129_{i}(k) {{ try {{ switch (k % 2) {{ case 0: return {a}; default: return {b}; }} }} catch (e) {{ return e ? {a} : 0; }} finally {{ void 0; }} }}"),
				format!("var ar129_{i} = (x = {a}, y = x + {b}) => `${{x}}:${{y}}`;"),
				format!("class P129_{i} {{ #k = {a}; get() {{ return this.#k + {b}; }} }}"),
				if i % 4 == 0 {
					format!("function bad129_{i}(a = `${{{a}` /* unterminated")
				} else {
					format!("function ok129_{i}() {{ return ({a}n + {b}n); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave335_nested_expr_arrow_private_optchain_tpl_err_fuzz() {
		let mut state: u32 = 0x3350_0335;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 23) + 1;
			let b = (next() % 17) + 1;
			let programs = [
				format!("function ne135_{i}(o) {{ return (((({a} + {b}) * 2) - (o?.a?.b?.c ?? {a})) | (o?.fn?.({b}) ?? 0)); }}"),
				format!("var ad135_{i} = (x = {a}, y = x * {b}, z = `${{x}}-${{y}}`) => ({{ x, y, z }});"),
				format!("class P135_{i} {{ #v = {a}; #m(d = {b}) {{ return this.#v + d; }} run() {{ return this.#m(); }} }}"),
				if i % 4 == 0 {
					format!("function bad135_{i}(o) {{ return o?.a?.( `${{{a}` + ")
				} else {
					format!("function ok135_{i}(o) {{ return `${{o?.k ?? {a}}}:${{{b}}}`; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave341_switch_try_finally_catch_arrow_private_tpl_err_fuzz() {
		let mut state: u32 = 0x3410_0341;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 29) + 1;
			let b = (next() % 19) + 1;
			let programs = [
				format!("function sw141_{i}(k) {{ try {{ switch (k) {{ case 0: {{ let x = {a}; return x; }} case 1: return {b}; default: return {a} + {b}; }} }} catch (e) {{ return `${{e}}:{a}`; }} finally {{ let f = {b}; void f; }} }}"),
				format!("var ar141_{i} = (a = {a}, b = a + {b}) => `${{a}}/${{b}}`;"),
				format!("class P141_{i} {{ #s = {a}; static #t = {b}; sum() {{ return this.#s + P141_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("function bad141_{i}(e) {{ try {{ switch (e) {{ case {a}: return `${{{b}`")
				} else {
					format!("function ok141_{i}() {{ return `${{{a} + {b}}}`; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave347_switch_try_finally_catch_arrow_private_tpl_err_fuzz() {
		let mut state: u32 = 0x3470_0347;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 31) + 1;
			let b = (next() % 23) + 1;
			let programs = [
				format!("function sw147_{i}(k) {{ try {{ switch (k) {{ case 0: return {a}; case 1: {{ const y = {b}; return y; }} default: return {a} - {b}; }} }} catch (e) {{ return `${{e}}-{b}`; }} finally {{ void {a}; }} }}"),
				format!("var ar147_{i} = (x = {a}, y = x * 2 + {b}) => `${{x}},${{y}}`;"),
				format!("class P147_{i} {{ #p = {a}; #q() {{ return this.#p + {b}; }} val() {{ return this.#q(); }} }}"),
				if i % 4 == 0 {
					format!("function bad147_{i}(e) {{ try {{ switch (e) {{ case {a}: return `${{{b}`")
				} else {
					format!("function ok147_{i}() {{ return `${{{a} * {b}}}`; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave353_switch_try_finally_catch_arrow_private_tpl_err_fuzz() {
		let mut state: u32 = 0x3530_0353;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 37) + 1;
			let b = (next() % 29) + 1;
			let programs = [
				format!("function sw153_{i}(k) {{ try {{ switch (k) {{ case 0: return {a}; case 1: {{ let z = {b}; return z; }} default: return {a} + {b}; }} }} catch (e) {{ return `${{e}}:{a}`; }} finally {{ void {b}; }} }}"),
				format!("var ar153_{i} = (x = {a}, y = x + {b}) => `${{x}}:${{y}}`;"),
				format!("class P153_{i} {{ #a = {a}; #b(d = {b}) {{ return this.#a + d; }} get() {{ return this.#b(); }} }}"),
				if i % 4 == 0 {
					format!("function bad153_{i}(e) {{ try {{ switch (e) {{ case {a}: return `${{{b}`")
				} else {
					format!("function ok153_{i}() {{ return `${{{a} - {b}}}`; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave359_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3590_0359;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 41) + 1;
			let b = (next() % 31) + 1;
			let programs = [
				format!("async function ag159_{i}(p) {{ return (await p)?.x ?? {a}; }}"),
				format!("function* gen159_{i}() {{ yield {a}; yield* [{b}, {a} + {b}]; }}"),
				format!("class S159_{i} {{ static #s = {a}; static get() {{ return S159_{i}.#s + {b}; }} }}"),
				if i % 4 == 0 {
					format!("async function bad159_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d159_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + y; }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave365_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3650_0365;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 43) + 1;
			let b = (next() % 37) + 1;
			let programs = [
				format!("async function ag165_{i}(o) {{ return (await o?.v) ?? {a}; }}"),
				format!("function* gen165_{i}(n) {{ yield n ?? {a}; yield {b}; }}"),
				format!("class S165_{i} {{ static #k = {a}; static read() {{ return S165_{i}.#k * {b}; }} }}"),
				if i % 4 == 0 {
					format!("function* bad165_{i}({{ a = {a} }} = ) {{ yield a?.(")
				} else {
					format!("function d165_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 1) + (q ?? 2); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave371_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3710_0371;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 47) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("async function ag171_{i}(x) {{ return (await x?.a?.b) ?? {a}; }}"),
				format!("function* gen171_{i}(k) {{ yield k ?? {b}; yield {a}; }}"),
				format!("class S171_{i} {{ static #n = {a}; static calc() {{ return S171_{i}.#n + {b}; }} }}"),
				if i % 4 == 0 {
					format!("async function bad171_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d171_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 0); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave377_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3770_0377;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 53) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("async function ag177_{i}(o) {{ return (await o?.x?.y) ?? {a}; }}"),
				format!("function* gen177_{i}(v) {{ yield v ?? {b}; yield {a} + {b}; }}"),
				format!("class S177_{i} {{ static #s = {a}; static read() {{ return S177_{i}.#s * {b}; }} }}"),
				if i % 4 == 0 {
					format!("function* bad177_{i}({{ x = {a} }} = ) {{ yield x?.(")
				} else {
					format!("function d177_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 1) + (b ?? 2); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave383_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3830_0383;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag183_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen183_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S183_{i} {{ static #t = {a}; static get() {{ return S183_{i}.#t + {b}; }} }}"),
				if i % 4 == 0 {
					format!("async function bad183_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d183_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave389_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3890_0389;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag189_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen189_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S189_{i} {{ static #t = {a}; static get() {{ return S189_{i}.#t + {b}; }} }}"),
				if i % 4 == 0 {
					format!("async function bad189_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d189_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave395_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3950_0395;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag195_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen195_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S195_{i} {{ static #t = {a}; static get() {{ return S195_{i}.#t + {b}; }} }}"),
				if i % 4 == 0 {
					format!("async function bad195_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d195_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave401_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4010_0401;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag201_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen201_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S201_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S201_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad201_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d201_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave407_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4070_0407;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag207_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen207_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S207_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S207_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad207_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d207_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave413_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4130_0413;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag213_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen213_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S213_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S213_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad213_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d213_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave419_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4190_0419;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag219_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen219_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S219_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S219_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad219_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d219_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave425_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4250_0425;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag225_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen225_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S225_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S225_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad225_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d225_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave431_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4310_0431;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag231_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen231_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S231_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S231_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad231_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d231_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave437_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4370_0437;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag237_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen237_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S237_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S237_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad237_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d237_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave443_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4430_0443;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag243_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen243_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S243_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S243_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad243_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d243_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave449_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4490_0449;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag249_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen249_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S249_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S249_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad249_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d249_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave455_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4550_0455;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag255_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen255_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S255_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S255_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad255_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d255_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave461_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4610_0461;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag261_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen261_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S261_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S261_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad261_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d261_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave467_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4670_0467;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag267_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen267_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S267_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S267_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad267_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d267_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave473_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4730_0473;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag273_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen273_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S273_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S273_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad273_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d273_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave479_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4790_0479;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag279_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen279_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S279_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S279_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad279_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d279_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave485_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4850_0485;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag285_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen285_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S285_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S285_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad285_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d285_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave491_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4910_0491;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag291_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen291_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S291_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S291_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad291_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d291_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave497_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x4970_0497;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag297_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen297_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S297_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S297_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad297_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d297_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave503_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5030_0503;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag303_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen303_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S303_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S303_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad303_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d303_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave509_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5090_0509;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag309_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen309_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S309_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S309_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad309_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d309_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave515_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5150_0515;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag315_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen315_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S315_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S315_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad315_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d315_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave521_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5210_0521;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag321_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen321_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S321_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S321_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad321_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d321_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave527_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5270_0527;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag327_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen327_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S327_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S327_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad327_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d327_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave533_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5330_0533;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag333_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen333_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S333_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S333_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad333_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d333_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave539_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5390_0539;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag339_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen339_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S339_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S339_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad339_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d339_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave545_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5450_0545;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag345_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen345_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S345_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S345_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad345_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d345_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave551_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5510_0551;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag351_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen351_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S351_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S351_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad351_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d351_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave557_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5570_0557;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag357_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen357_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S357_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S357_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad357_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d357_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave563_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5630_0563;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag363_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen363_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S363_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S363_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad363_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d363_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave569_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5690_0569;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag369_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen369_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S369_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S369_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad369_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d369_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave575_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5750_0575;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag375_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen375_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S375_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S375_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad375_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d375_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave581_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5810_0581;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag381_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen381_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S381_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S381_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad381_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d381_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave587_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5870_0587;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag387_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen387_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S387_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S387_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad387_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d387_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave593_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5930_0593;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag393_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen393_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S393_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S393_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad393_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d393_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave599_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x5990_0599;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag399_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen399_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S399_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S399_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad399_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d399_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave605_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6050_0605;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag405_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen405_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S405_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S405_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad405_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d405_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave611_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6110_0611;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag411_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen411_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S411_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S411_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad411_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d411_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave617_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6170_0617;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 61) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("async function ag417_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen417_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S417_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S417_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad417_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d417_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave623_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6230_0623;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 67) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("async function ag423_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen423_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S423_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S423_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad423_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d423_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave629_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6290_0629;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 71) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("async function ag429_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen429_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S429_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S429_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad429_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d429_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave635_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6350_0635;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 73) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("async function ag435_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen435_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S435_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S435_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad435_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d435_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave641_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6410_0641;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 79) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("async function ag441_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen441_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S441_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S441_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad441_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d441_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave647_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6470_0647;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 83) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("async function ag447_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen447_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S447_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S447_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad447_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d447_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave653_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6530_0653;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 89) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("async function ag453_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen453_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S453_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S453_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad453_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d453_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave659_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6590_0659;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 97) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("async function ag459_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen459_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S459_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S459_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad459_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d459_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave665_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6650_0665;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 101) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag465_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen465_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S465_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S465_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad465_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d465_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave671_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6710_0671;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag471_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen471_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S471_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S471_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad471_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d471_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave677_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6770_0677;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag677_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen677_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S677_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S677_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad677_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d677_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave683_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6830_0683;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag683_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen683_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S683_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S683_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad683_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d683_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave689_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6890_0689;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag689_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen689_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S689_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S689_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad689_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d689_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave695_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x6950_0695;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag695_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen695_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S695_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S695_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad695_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d695_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave701_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7010_0701;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag701_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen701_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S701_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S701_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad701_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d701_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave707_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7070_0707;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag707_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen707_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S707_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S707_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad707_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d707_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave713_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7130_0713;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag713_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen713_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S713_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S713_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad713_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d713_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave719_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7190_0719;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag719_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen719_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S719_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S719_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad719_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d719_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave725_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7250_0725;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag725_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen725_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S725_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S725_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad725_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d725_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave731_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7310_0731;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag731_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen731_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S731_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S731_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad731_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d731_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave737_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7370_0737;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag737_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen737_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S737_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S737_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad737_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d737_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave743_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7430_0743;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag743_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen743_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S743_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S743_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad743_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d743_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave749_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7490_0749;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag749_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen749_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S749_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S749_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad749_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d749_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave755_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7550_0755;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag755_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen755_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S755_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S755_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad755_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d755_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave761_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7610_0761;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag761_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen761_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S761_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S761_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad761_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d761_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave767_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7670_0767;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag767_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen767_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S767_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S767_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad767_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d767_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave773_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7730_0773;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag773_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen773_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S773_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S773_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad773_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d773_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave779_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7790_0779;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag779_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen779_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S779_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S779_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad779_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d779_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave785_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7850_0785;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag785_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen785_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S785_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S785_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad785_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d785_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave791_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7910_0791;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag791_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen791_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S791_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S791_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad791_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d791_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave797_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x7970_0797;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag797_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen797_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S797_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S797_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad797_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d797_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave803_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8030_0803;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag803_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen803_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S803_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S803_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad803_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d803_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave809_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8090_0809;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag809_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen809_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S809_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S809_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad809_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d809_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave815_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8150_0815;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag815_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen815_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S815_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S815_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad815_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d815_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave821_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8210_0821;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag821_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen821_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S821_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S821_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad821_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d821_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave827_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8270_0827;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag827_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen827_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S827_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S827_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad827_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d827_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave833_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8330_0833;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag833_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen833_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S833_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S833_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad833_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d833_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave839_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8390_0839;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag839_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen839_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S839_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S839_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad839_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d839_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave845_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8450_0845;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag845_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen845_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S845_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S845_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad845_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d845_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave851_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8510_0851;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag851_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen851_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S851_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S851_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad851_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d851_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave857_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8570_0857;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag857_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen857_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S857_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S857_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad857_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d857_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave863_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8630_0863;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag863_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen863_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S863_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S863_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad863_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d863_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave869_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8690_0869;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag869_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen869_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S869_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S869_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad869_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d869_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave875_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8750_0875;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag875_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen875_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S875_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S875_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad875_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d875_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave881_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8810_0881;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag881_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen881_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S881_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S881_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad881_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d881_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave887_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8870_0887;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag887_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen887_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S887_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S887_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad887_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d887_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave893_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8930_0893;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag893_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen893_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S893_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S893_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad893_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d893_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave899_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x8990_0899;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag899_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen899_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S899_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S899_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad899_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d899_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave905_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9050_0905;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag905_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen905_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S905_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S905_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad905_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d905_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave911_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9110_0911;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag911_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen911_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S911_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S911_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad911_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d911_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave917_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9170_0917;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag917_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen917_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S917_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S917_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad917_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d917_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave923_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9230_0923;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag923_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen923_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S923_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S923_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad923_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d923_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}
	#[test]
	fn deterministic_200_wave929_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9290_0929;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag929_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen929_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S929_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S929_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad929_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d929_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave935_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9350_0935;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag935_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen935_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S935_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S935_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad935_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d935_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave941_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9410_0941;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag941_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen941_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S941_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S941_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad941_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d941_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave947_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9470_0947;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag947_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen947_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S947_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S947_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad947_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d947_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave953_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9530_0953;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag953_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen953_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S953_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S953_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad953_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d953_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave959_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9590_0959;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag959_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen959_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S959_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S959_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad959_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d959_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave965_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9650_0965;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag965_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen965_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S965_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S965_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad965_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d965_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave970_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9700_0970;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag970_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen970_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S970_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S970_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad970_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d970_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave976_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9760_0976;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag976_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen976_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S976_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S976_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad976_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d976_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave982_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9820_0982;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag982_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen982_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S982_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S982_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad982_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d982_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave988_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9880_0988;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag988_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen988_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S988_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S988_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad988_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d988_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave994_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x9940_0994;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag994_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen994_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S994_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S994_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad994_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d994_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1000_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1000_1000;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1000_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1000_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1000_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1000_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1000_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1000_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1006_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1006_1006;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1006_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1006_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1006_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1006_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1006_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1006_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1012_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1012_1012;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1012_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1012_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1012_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1012_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1012_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1012_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1018_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1018_1018;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1018_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1018_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1018_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1018_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1018_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1018_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1024_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1024_1024;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1024_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1024_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1024_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1024_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1024_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1024_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1030_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1030_1030;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1030_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1030_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1030_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1030_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1030_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1030_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1036_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1036_1036;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1036_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1036_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1036_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1036_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1036_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1036_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1042_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1042_1042;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1042_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1042_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1042_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1042_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1042_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1042_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1048_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1048_1048;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1048_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1048_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1048_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1048_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1048_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1048_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1054_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1054_1054;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1054_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1054_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1054_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1054_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1054_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1054_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1062_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1062_1062;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1062_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1062_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1062_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1062_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1062_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1062_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1074_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1074_1074;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1074_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1074_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1074_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1074_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1074_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1074_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1080_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1080_1080;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1080_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1080_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1080_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1080_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1080_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1080_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1086_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1086_1086;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1086_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1086_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1086_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1086_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1086_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1086_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1092_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1092_1092;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1092_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1092_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1092_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1092_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1092_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1092_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1098_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1098_1098;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1098_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1098_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1098_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1098_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1098_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1098_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1104_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1104_1104;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1104_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1104_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1104_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1104_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1104_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1104_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1110_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1110_1110;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1110_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1110_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1110_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1110_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1110_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1110_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1116_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1116_1116;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1116_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1116_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1116_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1116_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1116_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1116_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1122_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1122_1122;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1122_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1122_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1122_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1122_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1122_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1122_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1128_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1128_1128;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1128_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1128_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1128_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1128_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1128_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1128_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1134_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1134_1134;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1134_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1134_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1134_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1134_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1134_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1134_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1140_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1140_1140;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1140_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1140_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1140_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1140_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1140_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1140_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1146_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1146_1146;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1146_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1146_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1146_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1146_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1146_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1146_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}
	#[test]
	fn deterministic_200_wave1149_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1149_1149;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1149_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1149_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1149_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1149_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1149_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1149_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1153_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1153_1153;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1153_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1153_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1153_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1153_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1153_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1153_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1158_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1158_1158;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1158_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1158_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1158_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1158_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1158_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1158_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1165_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1165_1165;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1165_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1165_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1165_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1165_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1165_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1165_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1171_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1171_1171;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1171_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1171_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1171_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1171_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1171_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1171_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1177_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1177_1177;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1177_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1177_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1177_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1177_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1177_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1177_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1183_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1183_1183;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1183_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1183_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1183_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1183_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1183_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1183_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1189_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1189_1189;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1189_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1189_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1189_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1189_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1189_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1189_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1196_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1196_1196;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1196_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1196_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1196_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1196_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1196_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1196_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1202_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1202_1202;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1202_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1202_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1202_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1202_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1202_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1202_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1208_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1208_1208;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1208_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1208_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1208_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1208_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1208_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1208_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1214_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1214_1214;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1214_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1214_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1214_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1214_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1214_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1214_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1220_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1220_1220;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1220_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1220_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1220_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1220_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1220_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1220_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1226_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1226_1226;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1226_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1226_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1226_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1226_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1226_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1226_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1232_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1232_1232;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1232_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1232_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1232_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1232_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1232_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1232_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1238_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1238_1238;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1238_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1238_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1238_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1238_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1238_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1238_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1244_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1244_1244;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1244_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1244_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1244_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1244_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1244_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1244_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1249_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1249_1249;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1249_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1249_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1249_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1249_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1249_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1249_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1254_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1254_1254;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1254_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1254_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1254_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1254_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1254_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1254_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1259_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1259_1259;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1259_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1259_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1259_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1259_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1259_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1259_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1264_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1264_1264;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1264_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1264_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1264_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1264_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1264_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1264_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1269_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1269_1269;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1269_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1269_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1269_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1269_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1269_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1269_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1274_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1274_1274;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1274_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1274_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1274_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1274_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1274_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1274_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1279_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1279_1279;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1279_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1279_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1279_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1279_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1279_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1279_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1284_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1284_1284;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1284_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1284_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1284_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1284_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1284_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1284_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1289_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1289_1289;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1289_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1289_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1289_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1289_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1289_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1289_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1296_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1296_1296;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1296_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1296_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1296_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1296_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1296_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1296_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1302_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1302_1302;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1302_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1302_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1302_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1302_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1302_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1302_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1308_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1308_1308;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1308_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1308_{i}(k) {{ yield k ?? {a}; yield {b} * 2; }}"),
				format!("class S1308_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1308_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1308_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1308_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 1); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1314_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1314_1314;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 109) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1314_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen1314_{i}(k) {{ yield k ?? {a}; yield {b} * 3; }}"),
				format!("class S1314_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S1314_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1314_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d1314_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 2); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1320_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1320_1320;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 113) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("async function ag1320_{i}(p) {{ return (await p?.r?.s) ?? {a}; }}"),
				format!("function* gen1320_{i}(k) {{ yield k ?? {a}; yield {b} * 4; }}"),
				format!("class S1320_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S1320_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1320_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d1320_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 3); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1326_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1326_1326;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 127) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("async function ag1326_{i}(p) {{ return (await p?.t?.u) ?? {a}; }}"),
				format!("function* gen1326_{i}(k) {{ yield k ?? {a}; yield {b} * 5; }}"),
				format!("class S1326_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S1326_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1326_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d1326_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 4); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1332_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1332_1332;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 131) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("async function ag1332_{i}(p) {{ return (await p?.v?.w) ?? {a}; }}"),
				format!("function* gen1332_{i}(k) {{ yield k ?? {a}; yield {b} * 6; }}"),
				format!("class S1332_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S1332_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1332_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d1332_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 5); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1338_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1338_1338;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 137) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("async function ag1338_{i}(p) {{ return (await p?.x?.y) ?? {a}; }}"),
				format!("function* gen1338_{i}(k) {{ yield k ?? {a}; yield {b} * 7; }}"),
				format!("class S1338_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S1338_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1338_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1338_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 6); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1344_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1344_1344;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 139) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("async function ag1344_{i}(p) {{ return (await p?.y?.z) ?? {a}; }}"),
				format!("function* gen1344_{i}(k) {{ yield k ?? {a}; yield {b} * 8; }}"),
				format!("class S1344_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S1344_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1344_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d1344_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 7); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1350_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1350_1350;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 149) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("async function ag1350_{i}(p) {{ return (await p?.a?.b) ?? {a}; }}"),
				format!("function* gen1350_{i}(k) {{ yield k ?? {a}; yield {b} * 9; }}"),
				format!("class S1350_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S1350_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1350_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1350_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 8); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1356_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1356_1356;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 151) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("async function ag1356_{i}(p) {{ return (await p?.c?.d) ?? {a}; }}"),
				format!("function* gen1356_{i}(k) {{ yield k ?? {a}; yield {b} * 10; }}"),
				format!("class S1356_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S1356_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1356_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d1356_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 9); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1362_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1362_1362;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 157) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("async function ag1362_{i}(p) {{ return (await p?.e?.f) ?? {a}; }}"),
				format!("function* gen1362_{i}(k) {{ yield k ?? {a}; yield {b} * 11; }}"),
				format!("class S1362_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S1362_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1362_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d1362_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 10); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1368_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1368_1368;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 163) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag1368_{i}(p) {{ return (await p?.g?.h) ?? {a}; }}"),
				format!("function* gen1368_{i}(k) {{ yield k ?? {a}; yield {b} * 12; }}"),
				format!("class S1368_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S1368_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1368_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d1368_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 11); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1374_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1374_1374;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 167) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("async function ag1374_{i}(p) {{ return (await p?.j?.k) ?? {a}; }}"),
				format!("function* gen1374_{i}(k) {{ yield k ?? {a}; yield {b} * 13; }}"),
				format!("class S1374_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S1374_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1374_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d1374_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 12); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1380_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1380_1380;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 173) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("async function ag1380_{i}(p) {{ return (await p?.m?.n) ?? {a}; }}"),
				format!("function* gen1380_{i}(k) {{ yield k ?? {a}; yield {b} * 14; }}"),
				format!("class S1380_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S1380_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1380_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d1380_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 13); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1386_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1386_1386;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 179) + 1;
			let b = (next() % 37) + 1;
			let programs = [
				format!("async function ag1386_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1386_{i}(k) {{ yield k ?? {a}; yield {b} * 15; }}"),
				format!("class S1386_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1386_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1386_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1386_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 14); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1392_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1392_1392;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 181) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("async function ag1392_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1392_{i}(k) {{ yield k ?? {a}; yield {b} * 16; }}"),
				format!("class S1392_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1392_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1392_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1392_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 15); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1398_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1398_1398;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 191) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("async function ag1398_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1398_{i}(k) {{ yield k ?? {a}; yield {b} * 17; }}"),
				format!("class S1398_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1398_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1398_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1398_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 16); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1404_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1404_1404;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 197) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("async function ag1404_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1404_{i}(k) {{ yield k ?? {a}; yield {b} * 18; }}"),
				format!("class S1404_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1404_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1404_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1404_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 17); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1410_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1410_1410;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 199) + 1;
			let b = (next() % 49) + 1;
			let programs = [
				format!("async function ag1410_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1410_{i}(k) {{ yield k ?? {a}; yield {b} * 19; }}"),
				format!("class S1410_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1410_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1410_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1410_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 18); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1416_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1416_1416;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 211) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("async function ag1416_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1416_{i}(k) {{ yield k ?? {a}; yield {b} * 20; }}"),
				format!("class S1416_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1416_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1416_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1416_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 19); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1422_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1422_1422;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 223) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("async function ag1422_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1422_{i}(k) {{ yield k ?? {a}; yield {b} * 21; }}"),
				format!("class S1422_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1422_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1422_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1422_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 20); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1428_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1428_1428;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 227) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("async function ag1428_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1428_{i}(k) {{ yield k ?? {a}; yield {b} * 22; }}"),
				format!("class S1428_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1428_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1428_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1428_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 21); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1438_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1438_1438;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 229) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("async function ag1438_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1438_{i}(k) {{ yield k ?? {a}; yield {b} * 23; }}"),
				format!("class S1438_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1438_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1438_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1438_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 22); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1444_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1444_1444;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 233) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("async function ag1444_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1444_{i}(k) {{ yield k ?? {a}; yield {b} * 24; }}"),
				format!("class S1444_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1444_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1444_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1444_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 23); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1450_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1450_1450;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 239) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("async function ag1450_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1450_{i}(k) {{ yield k ?? {a}; yield {b} * 25; }}"),
				format!("class S1450_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1450_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1450_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1450_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 24); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1456_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1456_1456;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 241) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("async function ag1456_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1456_{i}(k) {{ yield k ?? {a}; yield {b} * 26; }}"),
				format!("class S1456_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1456_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1456_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1456_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 25); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1462_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1462_1462;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 251) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("async function ag1462_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1462_{i}(k) {{ yield k ?? {a}; yield {b} * 27; }}"),
				format!("class S1462_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1462_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1462_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1462_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 26); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1468_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1468_1468;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1468_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1468_{i}(k) {{ yield k ?? {a}; yield {b} * 28; }}"),
				format!("class S1468_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1468_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1468_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1468_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 27); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1474_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1474_1474;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1474_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1474_{i}(k) {{ yield k ?? {a}; yield {b} * 29; }}"),
				format!("class S1474_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1474_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1474_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1474_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 28); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1480_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1480_1480;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1480_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1480_{i}(k) {{ yield k ?? {a}; yield {b} * 30; }}"),
				format!("class S1480_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1480_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1480_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1480_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 29); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1486_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1486_1486;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1486_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1486_{i}(k) {{ yield k ?? {a}; yield {b} * 31; }}"),
				format!("class S1486_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1486_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1486_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1486_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 30); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1493_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1493_1493;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1493_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1493_{i}(k) {{ yield k ?? {a}; yield {b} * 32; }}"),
				format!("class S1493_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1493_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1493_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1493_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 31); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1499_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1499_1499;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1499_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1499_{i}(k) {{ yield k ?? {a}; yield {b} * 33; }}"),
				format!("class S1499_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1499_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1499_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1499_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 32); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1505_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1505_1505;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1505_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1505_{i}(k) {{ yield k ?? {a}; yield {b} * 34; }}"),
				format!("class S1505_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1505_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1505_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1505_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 33); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1511_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1511_1511;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1511_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1511_{i}(k) {{ yield k ?? {a}; yield {b} * 35; }}"),
				format!("class S1511_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1511_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1511_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1511_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 34); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1517_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1517_1517;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1517_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1517_{i}(k) {{ yield k ?? {a}; yield {b} * 36; }}"),
				format!("class S1517_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1517_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1517_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1517_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 35); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1523_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1523_1523;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1523_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1523_{i}(k) {{ yield k ?? {a}; yield {b} * 37; }}"),
				format!("class S1523_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1523_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1523_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1523_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 36); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1529_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1529_1529;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1529_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1529_{i}(k) {{ yield k ?? {a}; yield {b} * 38; }}"),
				format!("class S1529_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1529_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1529_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1529_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 37); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1535_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1535_1535;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("async function ag1535_{i}(p) {{ return (await p?.p?.q) ?? {a}; }}"),
				format!("function* gen1535_{i}(k) {{ yield k ?? {a}; yield {b} * 39; }}"),
				format!("class S1535_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1535_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1535_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1535_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 38); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1541_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1541_1541;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 256) + 1;
			let b = (next() % 90) + 1;
			let programs = [
				format!("async function ag1541_{i}(q) {{ return (await q?.q?.r) ?? {a}; }}"),
				format!("function* gen1541_{i}(m) {{ yield m ?? {a}; yield {b} * 40; }}"),
				format!("class S1541_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S1541_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1541_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d1541_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 39); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1547_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1547_1547;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 257) + 1;
			let b = (next() % 91) + 1;
			let programs = [
				format!("async function ag1547_{i}(r) {{ return (await r?.r?.s) ?? {a}; }}"),
				format!("function* gen1547_{i}(n) {{ yield n ?? {a}; yield {b} * 41; }}"),
				format!("class S1547_{i} {{ static #i = {a}; static {{ this.#i += {b}; }} static get() {{ return S1547_{i}.#i; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1547_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d1547_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 40); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1553_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1553_1553;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 258) + 1;
			let b = (next() % 92) + 1;
			let programs = [
				format!("async function ag1553_{i}(s) {{ return (await s?.s?.t) ?? {a}; }}"),
				format!("function* gen1553_{i}(o) {{ yield o ?? {a}; yield {b} * 42; }}"),
				format!("class S1553_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S1553_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1553_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d1553_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 41); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1559_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1559_1559;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 259) + 1;
			let b = (next() % 93) + 1;
			let programs = [
				format!("async function ag1559_{i}(t) {{ return (await t?.t?.u) ?? {a}; }}"),
				format!("function* gen1559_{i}(p) {{ yield p ?? {a}; yield {b} * 43; }}"),
				format!("class S1559_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S1559_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1559_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d1559_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 42); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1565_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1565_1565;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 260) + 1;
			let b = (next() % 94) + 1;
			let programs = [
				format!("async function ag1565_{i}(u) {{ return (await u?.u?.v) ?? {a}; }}"),
				format!("function* gen1565_{i}(q) {{ yield q ?? {a}; yield {b} * 44; }}"),
				format!("class S1565_{i} {{ static #l = {a}; static {{ this.#l += {b}; }} static get() {{ return S1565_{i}.#l; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1565_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d1565_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 43); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1571_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1571_1571;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 261) + 1;
			let b = (next() % 95) + 1;
			let programs = [
				format!("async function ag1571_{i}(v) {{ return (await v?.v?.w) ?? {a}; }}"),
				format!("function* gen1571_{i}(r) {{ yield r ?? {a}; yield {b} * 45; }}"),
				format!("class S1571_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S1571_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1571_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d1571_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 44); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1577_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1577_1577;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 262) + 1;
			let b = (next() % 96) + 1;
			let programs = [
				format!("async function ag1577_{i}(w) {{ return (await w?.w?.x) ?? {a}; }}"),
				format!("function* gen1577_{i}(s) {{ yield s ?? {a}; yield {b} * 46; }}"),
				format!("class S1577_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S1577_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1577_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d1577_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 45); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1583_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1583_1583;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 263) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("async function ag1583_{i}(x) {{ return (await x?.x?.y) ?? {a}; }}"),
				format!("function* gen1583_{i}(t) {{ yield t ?? {a}; yield {b} * 47; }}"),
				format!("class S1583_{i} {{ static #o = {a}; static {{ this.#o += {b}; }} static get() {{ return S1583_{i}.#o; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1583_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1583_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 46); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1589_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1589_1589;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 264) + 1;
			let b = (next() % 98) + 1;
			let programs = [
				format!("async function ag1589_{i}(y) {{ return (await y?.y?.z) ?? {a}; }}"),
				format!("function* gen1589_{i}(u) {{ yield u ?? {a}; yield {b} * 48; }}"),
				format!("class S1589_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S1589_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1589_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d1589_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 47); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1595_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1595_1595;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 265) + 1;
			let b = (next() % 99) + 1;
			let programs = [
				format!("async function ag1595_{i}(z) {{ return (await z?.z?.a) ?? {a}; }}"),
				format!("function* gen1595_{i}(v) {{ yield v ?? {a}; yield {b} * 49; }}"),
				format!("class S1595_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S1595_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1595_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d1595_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 48); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1601_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1601_1601;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 266) + 1;
			let b = (next() % 100) + 1;
			let programs = [
				format!("async function ag1601_{i}(a) {{ return (await a?.a?.b) ?? {a}; }}"),
				format!("function* gen1601_{i}(w) {{ yield w ?? {a}; yield {b} * 50; }}"),
				format!("class S1601_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S1601_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1601_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1601_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 49); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1607_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1607_1607;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 267) + 1;
			let b = (next() % 101) + 1;
			let programs = [
				format!("async function ag1607_{i}(b) {{ return (await b?.b?.c) ?? {a}; }}"),
				format!("function* gen1607_{i}(x) {{ yield x ?? {a}; yield {b} * 51; }}"),
				format!("class S1607_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S1607_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1607_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d1607_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 50); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1613_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1613_1613;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 268) + 1;
			let b = (next() % 102) + 1;
			let programs = [
				format!("async function ag1613_{i}(c) {{ return (await c?.c?.d) ?? {a}; }}"),
				format!("function* gen1613_{i}(y) {{ yield y ?? {a}; yield {b} * 52; }}"),
				format!("class S1613_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1613_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1613_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d1613_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 51); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1619_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1619_1619;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 269) + 1;
			let b = (next() % 103) + 1;
			let programs = [
				format!("async function ag1619_{i}(d) {{ return (await d?.d?.e) ?? {a}; }}"),
				format!("function* gen1619_{i}(z) {{ yield z ?? {a}; yield {b} * 53; }}"),
				format!("class S1619_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S1619_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1619_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d1619_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 52); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1625_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1625_1625;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 271) + 1;
			let b = (next() % 107) + 1;
			let programs = [
				format!("async function ag1625_{i}(x) {{ return (await x?.a?.b) ?? {a}; }}"),
				format!("function* gen1625_{i}(v) {{ yield v ?? {a}; yield {b} * 41; }}"),
				format!("class S1625_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S1625_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1625_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1625_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 47); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1631_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1631_1631;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 277) + 1;
			let b = (next() % 109) + 1;
			let programs = [
				format!("async function ag1631_{i}(m) {{ return (await m?.p?.q) ?? {a}; }}"),
				format!("function* gen1631_{i}(r) {{ yield r ?? {a}; yield {b} * 43; }}"),
				format!("class S1631_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S1631_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1631_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d1631_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 51); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1637_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1637_1637;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 281) + 1;
			let b = (next() % 113) + 1;
			let programs = [
				format!("async function ag1637_{i}(u) {{ return (await u?.j?.k) ?? {a}; }}"),
				format!("function* gen1637_{i}(w) {{ yield w ?? {a}; yield {b} * 47; }}"),
				format!("class S1637_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S1637_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1637_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d1637_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 57); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1643_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1643_1643;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 283) + 1;
			let b = (next() % 127) + 1;
			let programs = [
				format!("async function ag1643_{i}(s) {{ return (await s?.u?.v) ?? {a}; }}"),
				format!("function* gen1643_{i}(t) {{ yield t ?? {a}; yield {b} * 49; }}"),
				format!("class S1643_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S1643_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1643_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d1643_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 61); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1649_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1649_1649;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 293) + 1;
			let b = (next() % 131) + 1;
			let programs = [
				format!("async function ag1649_{i}(q) {{ return (await q?.w?.z) ?? {a}; }}"),
				format!("function* gen1649_{i}(u) {{ yield u ?? {a}; yield {b} * 51; }}"),
				format!("class S1649_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S1649_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1649_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d1649_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 67); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1655_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1655_1655;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 307) + 1;
			let b = (next() % 137) + 1;
			let programs = [
				format!("async function ag1655_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen1655_{i}(p) {{ yield p ?? {a}; yield {b} * 55; }}"),
				format!("class S1655_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S1655_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1655_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d1655_{i}({{ k = {a}, l = {b} }} = {{}}) {{ return (k ?? 0) + (l ?? 71); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1661_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1661_1661;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 311) + 1;
			let b = (next() % 139) + 1;
			let programs = [
				format!("async function ag1661_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen1661_{i}(n) {{ yield n ?? {a}; yield {b} * 57; }}"),
				format!("class S1661_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1661_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1661_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d1661_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 73); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1667_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1667_1667;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 313) + 1;
			let b = (next() % 149) + 1;
			let programs = [
				format!("async function ag1667_{i}(f) {{ return (await f?.k?.l) ?? {a}; }}"),
				format!("function* gen1667_{i}(m) {{ yield m ?? {a}; yield {b} * 59; }}"),
				format!("class S1667_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S1667_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1667_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d1667_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 79); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1673_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1673_1673;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 317) + 1;
			let b = (next() % 151) + 1;
			let programs = [
				format!("async function ag1673_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen1673_{i}(k) {{ yield k ?? {a}; yield {b} * 61; }}"),
				format!("class S1673_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S1673_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1673_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d1673_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 83); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1679_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1679_1679;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 331) + 1;
			let b = (next() % 157) + 1;
			let programs = [
				format!("async function ag1679_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen1679_{i}(h) {{ yield h ?? {a}; yield {b} * 67; }}"),
				format!("class S1679_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S1679_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1679_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d1679_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 89); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1685_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1685_1685;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 337) + 1;
			let b = (next() % 163) + 1;
			let programs = [
				format!("async function ag1685_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen1685_{i}(d) {{ yield d ?? {a}; yield {b} * 71; }}"),
				format!("class S1685_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S1685_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1685_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1685_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 97); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1691_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1691_1691;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 347) + 1;
			let b = (next() % 167) + 1;
			let programs = [
				format!("async function ag1691_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen1691_{i}(f) {{ yield f ?? {a}; yield {b} * 73; }}"),
				format!("class S1691_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S1691_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1691_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d1691_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 101); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1697_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1697_1697;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 349) + 1;
			let b = (next() % 173) + 1;
			let programs = [
				format!("async function ag1697_{i}(h) {{ return (await h?.k?.m) ?? {a}; }}"),
				format!("function* gen1697_{i}(p) {{ yield p ?? {a}; yield {b} * 79; }}"),
				format!("class S1697_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S1697_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1697_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d1697_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 103); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1703_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1703_1703;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 353) + 1;
			let b = (next() % 179) + 1;
			let programs = [
				format!("async function ag1703_{i}(j) {{ return (await j?.n?.p) ?? {a}; }}"),
				format!("function* gen1703_{i}(q) {{ yield q ?? {a}; yield {b} * 83; }}"),
				format!("class S1703_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S1703_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1703_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d1703_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 107); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1709_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1709_1709;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 359) + 1;
			let b = (next() % 181) + 1;
			let programs = [
				format!("async function ag1709_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen1709_{i}(u) {{ yield u ?? {a}; yield {b} * 89; }}"),
				format!("class S1709_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S1709_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1709_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d1709_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 109); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1715_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1715_1715;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 367) + 1;
			let b = (next() % 191) + 1;
			let programs = [
				format!("async function ag1715_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen1715_{i}(y) {{ yield y ?? {a}; yield {b} * 97; }}"),
				format!("class S1715_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S1715_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1715_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d1715_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 113); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1721_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1721_1721;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 373) + 1;
			let b = (next() % 193) + 1;
			let programs = [
				format!("async function ag1721_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen1721_{i}(z) {{ yield z ?? {a}; yield {b} * 101; }}"),
				format!("class S1721_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S1721_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1721_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1721_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 119); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1727_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1727_1727;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 379) + 1;
			let b = (next() % 197) + 1;
			let programs = [
				format!("async function ag1727_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen1727_{i}(u) {{ yield u ?? {a}; yield {b} * 103; }}"),
				format!("class S1727_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S1727_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1727_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d1727_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 127); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1733_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1733_1733;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 383) + 1;
			let b = (next() % 199) + 1;
			let programs = [
				format!("async function ag1733_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen1733_{i}(v) {{ yield v ?? {a}; yield {b} * 107; }}"),
				format!("class S1733_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S1733_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1733_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d1733_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 131); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1739_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1739_1739;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 389) + 1;
			let b = (next() % 211) + 1;
			let programs = [
				format!("async function ag1739_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen1739_{i}(w) {{ yield w ?? {a}; yield {b} * 109; }}"),
				format!("class S1739_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1739_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1739_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1739_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 137); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1745_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1745_1745;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 397) + 1;
			let b = (next() % 223) + 1;
			let programs = [
				format!("async function ag1745_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen1745_{i}(k) {{ yield k ?? {a}; yield {b} * 113; }}"),
				format!("class S1745_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S1745_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1745_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1745_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 139); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1751_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1751_1751;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 401) + 1;
			let b = (next() % 227) + 1;
			let programs = [
				format!("async function ag1751_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen1751_{i}(j) {{ yield j ?? {a}; yield {b} * 127; }}"),
				format!("class S1751_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S1751_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1751_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d1751_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 149); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1757_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1757_1757;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 409) + 1;
			let b = (next() % 229) + 1;
			let programs = [
				format!("async function ag1757_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen1757_{i}(h) {{ yield h ?? {a}; yield {b} * 131; }}"),
				format!("class S1757_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S1757_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1757_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d1757_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 151); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1763_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1763_1763;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 419) + 1;
			let b = (next() % 233) + 1;
			let programs = [
				format!("async function ag1763_{i}(d) {{ return (await d?.e?.f) ?? {a}; }}"),
				format!("function* gen1763_{i}(g) {{ yield g ?? {a}; yield {b} * 137; }}"),
				format!("class S1763_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S1763_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1763_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d1763_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 157); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1769_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1769_1769;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 421) + 1;
			let b = (next() % 239) + 1;
			let programs = [
				format!("async function ag1769_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen1769_{i}(f) {{ yield f ?? {a}; yield {b} * 139; }}"),
				format!("class S1769_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S1769_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1769_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d1769_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 163); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1775_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1775_1775;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 431) + 1;
			let b = (next() % 241) + 1;
			let programs = [
				format!("async function ag1775_{i}(f) {{ return (await f?.g?.h) ?? {a}; }}"),
				format!("function* gen1775_{i}(e) {{ yield e ?? {a}; yield {b} * 149; }}"),
				format!("class S1775_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S1775_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1775_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d1775_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 167); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1781_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1781_1781;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 433) + 1;
			let b = (next() % 251) + 1;
			let programs = [
				format!("async function ag1781_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen1781_{i}(d) {{ yield d ?? {a}; yield {b} * 151; }}"),
				format!("class S1781_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S1781_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1781_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d1781_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 173); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1787_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1787_1787;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 439) + 1;
			let b = (next() % 257) + 1;
			let programs = [
				format!("async function ag1787_{i}(h) {{ return (await h?.j?.k) ?? {a}; }}"),
				format!("function* gen1787_{i}(c) {{ yield c ?? {a}; yield {b} * 157; }}"),
				format!("class S1787_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S1787_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1787_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d1787_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 179); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1793_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1793_1793;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 443) + 1;
			let b = (next() % 263) + 1;
			let programs = [
				format!("async function ag1793_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen1793_{i}(b) {{ yield b ?? {a}; yield {b} * 163; }}"),
				format!("class S1793_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S1793_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1793_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d1793_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 181); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1799_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1799_1799;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 449) + 1;
			let b = (next() % 269) + 1;
			let programs = [
				format!("async function ag1799_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen1799_{i}(a) {{ yield a ?? {a}; yield {b} * 167; }}"),
				format!("class S1799_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1799_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1799_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d1799_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 191); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1805_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1805_1805;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 457) + 1;
			let b = (next() % 271) + 1;
			let programs = [
				format!("async function ag1805_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen1805_{i}(u) {{ yield u ?? {a}; yield {b} * 173; }}"),
				format!("class S1805_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S1805_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1805_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d1805_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 193); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1811_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1811_1811;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 461) + 1;
			let b = (next() % 277) + 1;
			let programs = [
				format!("async function ag1811_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen1811_{i}(v) {{ yield v ?? {a}; yield {b} * 179; }}"),
				format!("class S1811_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S1811_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1811_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1811_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 197); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1817_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1817_1817;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 463) + 1;
			let b = (next() % 281) + 1;
			let programs = [
				format!("async function ag1817_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen1817_{i}(w) {{ yield w ?? {a}; yield {b} * 181; }}"),
				format!("class S1817_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S1817_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1817_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d1817_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 199); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1823_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1823_1823;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 467) + 1;
			let b = (next() % 283) + 1;
			let programs = [
				format!("async function ag1823_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen1823_{i}(x) {{ yield x ?? {a}; yield {b} * 183; }}"),
				format!("class S1823_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S1823_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1823_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d1823_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 201); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1829_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1829_1829;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 479) + 1;
			let b = (next() % 293) + 1;
			let programs = [
				format!("async function ag1829_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen1829_{i}(y) {{ yield y ?? {a}; yield {b} * 185; }}"),
				format!("class S1829_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S1829_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1829_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d1829_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 203); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1835_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1835_1835;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 487) + 1;
			let b = (next() % 307) + 1;
			let programs = [
				format!("async function ag1835_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen1835_{i}(z) {{ yield z ?? {a}; yield {b} * 187; }}"),
				format!("class S1835_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S1835_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1835_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d1835_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 205); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1841_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1841_1841;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 491) + 1;
			let b = (next() % 311) + 1;
			let programs = [
				format!("async function ag1841_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen1841_{i}(a) {{ yield a ?? {a}; yield {b} * 189; }}"),
				format!("class S1841_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S1841_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1841_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d1841_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 207); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1847_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1847_1847;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 499) + 1;
			let b = (next() % 313) + 1;
			let programs = [
				format!("async function ag1847_{i}(w) {{ return (await w?.x?.y) ?? {a}; }}"),
				format!("function* gen1847_{i}(b) {{ yield b ?? {a}; yield {b} * 191; }}"),
				format!("class S1847_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S1847_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1847_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d1847_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 209); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1853_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1853_1853;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 503) + 1;
			let b = (next() % 317) + 1;
			let programs = [
				format!("async function ag1853_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen1853_{i}(c) {{ yield c ?? {a}; yield {b} * 193; }}"),
				format!("class S1853_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S1853_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1853_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1853_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 211); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1859_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1859_1859;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 509) + 1;
			let b = (next() % 331) + 1;
			let programs = [
				format!("async function ag1859_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen1859_{i}(d) {{ yield d ?? {a}; yield {b} * 197; }}"),
				format!("class S1859_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S1859_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1859_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d1859_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 223); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1865_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1865_1865;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 521) + 1;
			let b = (next() % 337) + 1;
			let programs = [
				format!("async function ag1865_{i}(z) {{ return (await z?.a?.b) ?? {a}; }}"),
				format!("function* gen1865_{i}(e) {{ yield e ?? {a}; yield {b} * 199; }}"),
				format!("class S1865_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S1865_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1865_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d1865_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 227); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1871_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1871_1871;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 523) + 1;
			let b = (next() % 347) + 1;
			let programs = [
				format!("async function ag1871_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen1871_{i}(f) {{ yield f ?? {a}; yield {b} * 211; }}"),
				format!("class S1871_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S1871_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1871_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1871_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 229); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1877_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1877_1877;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 541) + 1;
			let b = (next() % 349) + 1;
			let programs = [
				format!("async function ag1877_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen1877_{i}(g) {{ yield g ?? {a}; yield {b} * 223; }}"),
				format!("class S1877_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S1877_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1877_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d1877_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 233); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1883_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1883_1883;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 547) + 1;
			let b = (next() % 353) + 1;
			let programs = [
				format!("async function ag1883_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen1883_{i}(h) {{ yield h ?? {a}; yield {b} * 227; }}"),
				format!("class S1883_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S1883_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1883_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d1883_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 239); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1889_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1889_1889;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 557) + 1;
			let b = (next() % 359) + 1;
			let programs = [
				format!("async function ag1889_{i}(d) {{ return (await d?.e?.f) ?? {a}; }}"),
				format!("function* gen1889_{i}(j) {{ yield j ?? {a}; yield {b} * 229; }}"),
				format!("class S1889_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S1889_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1889_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d1889_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 241); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1895_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1895_1895;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 563) + 1;
			let b = (next() % 367) + 1;
			let programs = [
				format!("async function ag1895_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen1895_{i}(p) {{ yield p ?? {a}; yield {b} * 233; }}"),
				format!("class S1895_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S1895_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1895_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d1895_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 242); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1901_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1901_1901;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 569) + 1;
			let b = (next() % 373) + 1;
			let programs = [
				format!("async function ag1901_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen1901_{i}(t) {{ yield t ?? {a}; yield {b} * 239; }}"),
				format!("class S1901_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1901_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1901_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d1901_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 243); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1907_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1907_1907;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 571) + 1;
			let b = (next() % 379) + 1;
			let programs = [
				format!("async function ag1907_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen1907_{i}(z) {{ yield z ?? {a}; yield {b} * 241; }}"),
				format!("class S1907_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S1907_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1907_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d1907_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 244); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1913_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1913_1913;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 577) + 1;
			let b = (next() % 383) + 1;
			let programs = [
				format!("async function ag1913_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen1913_{i}(d) {{ yield d ?? {a}; yield {b} * 243; }}"),
				format!("class S1913_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S1913_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1913_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d1913_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 245); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1919_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1919_1919;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 587) + 1;
			let b = (next() % 389) + 1;
			let programs = [
				format!("async function ag1919_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen1919_{i}(h) {{ yield h ?? {a}; yield {b} * 245; }}"),
				format!("class S1919_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S1919_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1919_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d1919_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 246); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1925_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1925_1925;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 593) + 1;
			let b = (next() % 397) + 1;
			let programs = [
				format!("async function ag1925_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen1925_{i}(n) {{ yield n ?? {a}; yield {b} * 247; }}"),
				format!("class S1925_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S1925_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1925_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d1925_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 247); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1931_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1931_1931;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 599) + 1;
			let b = (next() % 401) + 1;
			let programs = [
				format!("async function ag1931_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen1931_{i}(s) {{ yield s ?? {a}; yield {b} * 249; }}"),
				format!("class S1931_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S1931_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1931_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1931_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 248); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1937_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1937_1937;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 601) + 1;
			let b = (next() % 409) + 1;
			let programs = [
				format!("async function ag1937_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen1937_{i}(w) {{ yield w ?? {a}; yield {b} * 251; }}"),
				format!("class S1937_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S1937_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1937_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d1937_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 249); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1943_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1943_1943;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 607) + 1;
			let b = (next() % 419) + 1;
			let programs = [
				format!("async function ag1943_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen1943_{i}(a) {{ yield a ?? {a}; yield {b} * 253; }}"),
				format!("class S1943_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S1943_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1943_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d1943_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 250); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1949_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1949_1949;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 613) + 1;
			let b = (next() % 421) + 1;
			let programs = [
				format!("async function ag1949_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen1949_{i}(e) {{ yield e ?? {a}; yield {b} * 257; }}"),
				format!("class S1949_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S1949_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1949_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d1949_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 251); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1955_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1955_1955;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 617) + 1;
			let b = (next() % 431) + 1;
			let programs = [
				format!("async function ag1955_{i}(f) {{ return (await f?.g?.h) ?? {a}; }}"),
				format!("function* gen1955_{i}(k) {{ yield k ?? {a}; yield {b} * 263; }}"),
				format!("class S1955_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S1955_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1955_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d1955_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 252); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1961_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1961_1961;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 619) + 1;
			let b = (next() % 433) + 1;
			let programs = [
				format!("async function ag1961_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen1961_{i}(m) {{ yield m ?? {a}; yield {b} * 269; }}"),
				format!("class S1961_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S1961_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1961_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d1961_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 253); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1967_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1967_1967;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 631) + 1;
			let b = (next() % 439) + 1;
			let programs = [
				format!("async function ag1967_{i}(h) {{ return (await h?.j?.k) ?? {a}; }}"),
				format!("function* gen1967_{i}(n) {{ yield n ?? {a}; yield {b} * 271; }}"),
				format!("class S1967_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S1967_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1967_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d1967_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 254); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1973_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1973_1973;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 641) + 1;
			let b = (next() % 443) + 1;
			let programs = [
				format!("async function ag1973_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen1973_{i}(p) {{ yield p ?? {a}; yield {b} * 277; }}"),
				format!("class S1973_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S1973_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1973_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d1973_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 255); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1979_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1979_1979;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 643) + 1;
			let b = (next() % 449) + 1;
			let programs = [
				format!("async function ag1979_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen1979_{i}(q) {{ yield q ?? {a}; yield {b} * 281; }}"),
				format!("class S1979_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S1979_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1979_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d1979_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 256); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1985_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1985_1985;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 647) + 1;
			let b = (next() % 457) + 1;
			let programs = [
				format!("async function ag1985_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen1985_{i}(r) {{ yield r ?? {a}; yield {b} * 283; }}"),
				format!("class S1985_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S1985_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1985_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d1985_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 257); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1991_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1991_1991;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 653) + 1;
			let b = (next() % 461) + 1;
			let programs = [
				format!("async function ag1991_{i}(n) {{ return (await n?.p?.q) ?? {a}; }}"),
				format!("function* gen1991_{i}(s) {{ yield s ?? {a}; yield {b} * 293; }}"),
				format!("class S1991_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S1991_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1991_{i}({{ n = {a} }} = ) {{ return await n?.(")
				} else {
					format!("function d1991_{i}({{ n = {a}, p = {b} }} = {{}}) {{ return (n ?? 0) + (p ?? 258); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave1997_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x1997_1997;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 659) + 1;
			let b = (next() % 463) + 1;
			let programs = [
				format!("async function ag1997_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen1997_{i}(t) {{ yield t ?? {a}; yield {b} * 307; }}"),
				format!("class S1997_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S1997_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad1997_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d1997_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 259); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2003_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2003_2003;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 661) + 1;
			let b = (next() % 467) + 1;
			let programs = [
				format!("async function ag2003_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen2003_{i}(u) {{ yield u ?? {a}; yield {b} * 311; }}"),
				format!("class S2003_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S2003_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2003_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d2003_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 260); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2009_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2009_2009;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 673) + 1;
			let b = (next() % 479) + 1;
			let programs = [
				format!("async function ag2009_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen2009_{i}(v) {{ yield v ?? {a}; yield {b} * 313; }}"),
				format!("class S2009_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S2009_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2009_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d2009_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 261); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2015_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2015_2015;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 677) + 1;
			let b = (next() % 487) + 1;
			let programs = [
				format!("async function ag2015_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen2015_{i}(w) {{ yield w ?? {a}; yield {b} * 317; }}"),
				format!("class S2015_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S2015_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2015_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d2015_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 262); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2021_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2021_2021;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 683) + 1;
			let b = (next() % 491) + 1;
			let programs = [
				format!("async function ag2021_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen2021_{i}(x) {{ yield x ?? {a}; yield {b} * 331; }}"),
				format!("class S2021_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S2021_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2021_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d2021_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 263); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2027_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2027_2027;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 691) + 1;
			let b = (next() % 499) + 1;
			let programs = [
				format!("async function ag2027_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen2027_{i}(y) {{ yield y ?? {a}; yield {b} * 337; }}"),
				format!("class S2027_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S2027_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2027_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d2027_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 264); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2033_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2033_2033;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 701) + 1;
			let b = (next() % 503) + 1;
			let programs = [
				format!("async function ag2033_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen2033_{i}(z) {{ yield z ?? {a}; yield {b} * 347; }}"),
				format!("class S2033_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S2033_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2033_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d2033_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 265); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2039_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2039_2039;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 709) + 1;
			let b = (next() % 509) + 1;
			let programs = [
				format!("async function ag2039_{i}(w) {{ return (await w?.x?.y) ?? {a}; }}"),
				format!("function* gen2039_{i}(a) {{ yield a ?? {a}; yield {b} * 349; }}"),
				format!("class S2039_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S2039_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2039_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d2039_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 266); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2045_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2045_2045;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 719) + 1;
			let b = (next() % 521) + 1;
			let programs = [
				format!("async function ag2045_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen2045_{i}(b) {{ yield b ?? {a}; yield {b} * 353; }}"),
				format!("class S2045_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S2045_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2045_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d2045_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 267); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2051_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2051_2051;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 727) + 1;
			let b = (next() % 523) + 1;
			let programs = [
				format!("async function ag2051_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2051_{i}(c) {{ yield c ?? {a}; yield {b} * 359; }}"),
				format!("class S2051_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S2051_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2051_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2051_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 268); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2057_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2057_2057;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 733) + 1;
			let b = (next() % 541) + 1;
			let programs = [
				format!("async function ag2057_{i}(z) {{ return (await z?.a?.b) ?? {a}; }}"),
				format!("function* gen2057_{i}(d) {{ yield d ?? {a}; yield {b} * 367; }}"),
				format!("class S2057_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S2057_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2057_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d2057_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 269); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2063_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2063_2063;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 739) + 1;
			let b = (next() % 547) + 1;
			let programs = [
				format!("async function ag2063_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen2063_{i}(e) {{ yield e ?? {a}; yield {b} * 373; }}"),
				format!("class S2063_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S2063_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2063_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d2063_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 270); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2069_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2069_2069;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 743) + 1;
			let b = (next() % 557) + 1;
			let programs = [
				format!("async function ag2069_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen2069_{i}(f) {{ yield f ?? {a}; yield {b} * 379; }}"),
				format!("class S2069_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S2069_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2069_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d2069_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 271); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2075_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2075_2075;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 751) + 1;
			let b = (next() % 563) + 1;
			let programs = [
				format!("async function ag2075_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen2075_{i}(g) {{ yield g ?? {a}; yield {b} * 383; }}"),
				format!("class S2075_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S2075_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2075_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d2075_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 272); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2081_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2081_2081;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 757) + 1;
			let b = (next() % 569) + 1;
			let programs = [
				format!("async function ag2081_{i}(d) {{ return (await d?.e?.f) ?? {a}; }}"),
				format!("function* gen2081_{i}(h) {{ yield h ?? {a}; yield {b} * 389; }}"),
				format!("class S2081_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S2081_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2081_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d2081_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 273); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2087_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2087_2087;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 761) + 1;
			let b = (next() % 571) + 1;
			let programs = [
				format!("async function ag2087_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen2087_{i}(j) {{ yield j ?? {a}; yield {b} * 397; }}"),
				format!("class S2087_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S2087_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2087_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d2087_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 274); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2093_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2093_2093;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 769) + 1;
			let b = (next() % 577) + 1;
			let programs = [
				format!("async function ag2093_{i}(f) {{ return (await f?.g?.h) ?? {a}; }}"),
				format!("function* gen2093_{i}(k) {{ yield k ?? {a}; yield {b} * 401; }}"),
				format!("class S2093_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S2093_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2093_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d2093_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 275); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2099_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2099_2099;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 773) + 1;
			let b = (next() % 587) + 1;
			let programs = [
				format!("async function ag2099_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen2099_{i}(m) {{ yield m ?? {a}; yield {b} * 409; }}"),
				format!("class S2099_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S2099_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2099_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d2099_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 276); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2105_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2105_2105;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 787) + 1;
			let b = (next() % 593) + 1;
			let programs = [
				format!("async function ag2105_{i}(h) {{ return (await h?.j?.k) ?? {a}; }}"),
				format!("function* gen2105_{i}(n) {{ yield n ?? {a}; yield {b} * 419; }}"),
				format!("class S2105_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S2105_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2105_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d2105_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 277); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2111_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2111_2111;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 797) + 1;
			let b = (next() % 599) + 1;
			let programs = [
				format!("async function ag2111_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen2111_{i}(p) {{ yield p ?? {a}; yield {b} * 421; }}"),
				format!("class S2111_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S2111_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2111_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d2111_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 278); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2117_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2117_2117;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 809) + 1;
			let b = (next() % 601) + 1;
			let programs = [
				format!("async function ag2117_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen2117_{i}(q) {{ yield q ?? {a}; yield {b} * 431; }}"),
				format!("class S2117_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S2117_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2117_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d2117_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 279); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2123_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2123_2123;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 811) + 1;
			let b = (next() % 607) + 1;
			let programs = [
				format!("async function ag2123_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen2123_{i}(r) {{ yield r ?? {a}; yield {b} * 433; }}"),
				format!("class S2123_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S2123_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2123_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d2123_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 280); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2129_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2129_2129;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 821) + 1;
			let b = (next() % 613) + 1;
			let programs = [
				format!("async function ag2129_{i}(n) {{ return (await n?.p?.q) ?? {a}; }}"),
				format!("function* gen2129_{i}(s) {{ yield s ?? {a}; yield {b} * 439; }}"),
				format!("class S2129_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S2129_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2129_{i}({{ n = {a} }} = ) {{ return await n?.(")
				} else {
					format!("function d2129_{i}({{ n = {a}, p = {b} }} = {{}}) {{ return (n ?? 0) + (p ?? 281); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2135_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2135_2135;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 823) + 1;
			let b = (next() % 617) + 1;
			let programs = [
				format!("async function ag2135_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen2135_{i}(t) {{ yield t ?? {a}; yield {b} * 443; }}"),
				format!("class S2135_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S2135_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2135_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d2135_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 282); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2141_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2141_2141;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 827) + 1;
			let b = (next() % 619) + 1;
			let programs = [
				format!("async function ag2141_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen2141_{i}(u) {{ yield u ?? {a}; yield {b} * 449; }}"),
				format!("class S2141_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S2141_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2141_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d2141_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 283); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2147_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2147_2147;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 829) + 1;
			let b = (next() % 631) + 1;
			let programs = [
				format!("async function ag2147_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen2147_{i}(v) {{ yield v ?? {a}; yield {b} * 457; }}"),
				format!("class S2147_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S2147_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2147_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d2147_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 284); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2153_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2153_2153;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 839) + 1;
			let b = (next() % 641) + 1;
			let programs = [
				format!("async function ag2153_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen2153_{i}(w) {{ yield w ?? {a}; yield {b} * 461; }}"),
				format!("class S2153_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S2153_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2153_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d2153_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 285); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2159_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2159_2159;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 853) + 1;
			let b = (next() % 643) + 1;
			let programs = [
				format!("async function ag2159_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen2159_{i}(x) {{ yield x ?? {a}; yield {b} * 463; }}"),
				format!("class S2159_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S2159_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2159_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d2159_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 286); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2165_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2165_2165;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 857) + 1;
			let b = (next() % 647) + 1;
			let programs = [
				format!("async function ag2165_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen2165_{i}(y) {{ yield y ?? {a}; yield {b} * 467; }}"),
				format!("class S2165_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S2165_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2165_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d2165_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 287); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2171_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2171_2171;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 859) + 1;
			let b = (next() % 653) + 1;
			let programs = [
				format!("async function ag2171_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen2171_{i}(z) {{ yield z ?? {a}; yield {b} * 479; }}"),
				format!("class S2171_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S2171_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2171_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d2171_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 288); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2177_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2177_2177;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 863) + 1;
			let b = (next() % 659) + 1;
			let programs = [
				format!("async function ag2177_{i}(w) {{ return (await w?.x?.y) ?? {a}; }}"),
				format!("function* gen2177_{i}(a) {{ yield a ?? {a}; yield {b} * 487; }}"),
				format!("class S2177_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S2177_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2177_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d2177_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 289); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2183_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2183_2183;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 877) + 1;
			let b = (next() % 661) + 1;
			let programs = [
				format!("async function ag2183_{i}(y) {{ return (await y?.z?.w) ?? {a}; }}"),
				format!("function* gen2183_{i}(b) {{ yield b ?? {a}; yield {b} * 491; }}"),
				format!("class S2183_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S2183_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2183_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2183_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 290); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2189_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2189_2189;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 881) + 1;
			let b = (next() % 673) + 1;
			let programs = [
				format!("async function ag2189_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen2189_{i}(c) {{ yield c ?? {a}; yield {b} * 499; }}"),
				format!("class S2189_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S2189_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2189_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d2189_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 291); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2195_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2195_2195;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 883) + 1;
			let b = (next() % 677) + 1;
			let programs = [
				format!("async function ag2195_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen2195_{i}(d) {{ yield d ?? {a}; yield {b} * 503; }}"),
				format!("class S2195_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S2195_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2195_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d2195_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 292); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2201_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2201_2201;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 887) + 1;
			let b = (next() % 683) + 1;
			let programs = [
				format!("async function ag2201_{i}(w) {{ return (await w?.x?.y) ?? {a}; }}"),
				format!("function* gen2201_{i}(e) {{ yield e ?? {a}; yield {b} * 509; }}"),
				format!("class S2201_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S2201_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2201_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d2201_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 293); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2207_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2207_2207;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 907) + 1;
			let b = (next() % 691) + 1;
			let programs = [
				format!("async function ag2207_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen2207_{i}(f) {{ yield f ?? {a}; yield {b} * 521; }}"),
				format!("class S2207_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S2207_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2207_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d2207_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 294); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2213_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2213_2213;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 911) + 1;
			let b = (next() % 701) + 1;
			let programs = [
				format!("async function ag2213_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2213_{i}(g) {{ yield g ?? {a}; yield {b} * 523; }}"),
				format!("class S2213_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S2213_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2213_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2213_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 295); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2219_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2219_2219;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 919) + 1;
			let b = (next() % 709) + 1;
			let programs = [
				format!("async function ag2219_{i}(z) {{ return (await z?.a?.b) ?? {a}; }}"),
				format!("function* gen2219_{i}(h) {{ yield h ?? {a}; yield {b} * 541; }}"),
				format!("class S2219_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S2219_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2219_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d2219_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 296); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2225_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2225_2225;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 929) + 1;
			let b = (next() % 719) + 1;
			let programs = [
				format!("async function ag2225_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen2225_{i}(j) {{ yield j ?? {a}; yield {b} * 547; }}"),
				format!("class S2225_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S2225_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2225_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d2225_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 297); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2231_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2231_2231;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 937) + 1;
			let b = (next() % 727) + 1;
			let programs = [
				format!("async function ag2231_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen2231_{i}(k) {{ yield k ?? {a}; yield {b} * 557; }}"),
				format!("class S2231_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S2231_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2231_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d2231_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 298); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2237_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2237_2237;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 941) + 1;
			let b = (next() % 733) + 1;
			let programs = [
				format!("async function ag2237_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen2237_{i}(m) {{ yield m ?? {a}; yield {b} * 563; }}"),
				format!("class S2237_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S2237_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2237_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d2237_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 299); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2243_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2243_2243;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 947) + 1;
			let b = (next() % 739) + 1;
			let programs = [
				format!("async function ag2243_{i}(d) {{ return (await d?.e?.f) ?? {a}; }}"),
				format!("function* gen2243_{i}(p) {{ yield p ?? {a}; yield {b} * 569; }}"),
				format!("class S2243_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S2243_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2243_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d2243_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 300); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2249_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2249_2249;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 953) + 1;
			let b = (next() % 743) + 1;
			let programs = [
				format!("async function ag2249_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen2249_{i}(q) {{ yield q ?? {a}; yield {b} * 571; }}"),
				format!("class S2249_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S2249_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2249_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d2249_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 301); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2255_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2255_2255;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 967) + 1;
			let b = (next() % 751) + 1;
			let programs = [
				format!("async function ag2255_{i}(f) {{ return (await f?.g?.h) ?? {a}; }}"),
				format!("function* gen2255_{i}(r) {{ yield r ?? {a}; yield {b} * 577; }}"),
				format!("class S2255_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S2255_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2255_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d2255_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 302); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2261_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2261_2261;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 971) + 1;
			let b = (next() % 757) + 1;
			let programs = [
				format!("async function ag2261_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen2261_{i}(s) {{ yield s ?? {a}; yield {b} * 587; }}"),
				format!("class S2261_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S2261_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2261_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d2261_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 303); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2267_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2267_2267;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 977) + 1;
			let b = (next() % 761) + 1;
			let programs = [
				format!("async function ag2267_{i}(h) {{ return (await h?.j?.k) ?? {a}; }}"),
				format!("function* gen2267_{i}(t) {{ yield t ?? {a}; yield {b} * 593; }}"),
				format!("class S2267_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S2267_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2267_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d2267_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 304); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2273_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2273_2273;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 983) + 1;
			let b = (next() % 769) + 1;
			let programs = [
				format!("async function ag2273_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen2273_{i}(u) {{ yield u ?? {a}; yield {b} * 599; }}"),
				format!("class S2273_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S2273_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2273_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d2273_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 305); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2279_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2279_2279;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 991) + 1;
			let b = (next() % 773) + 1;
			let programs = [
				format!("async function ag2279_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen2279_{i}(v) {{ yield v ?? {a}; yield {b} * 601; }}"),
				format!("class S2279_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S2279_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2279_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d2279_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 306); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2285_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2285_2285;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 997) + 1;
			let b = (next() % 787) + 1;
			let programs = [
				format!("async function ag2285_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen2285_{i}(w) {{ yield w ?? {a}; yield {b} * 607; }}"),
				format!("class S2285_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S2285_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2285_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d2285_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 307); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2291_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2291_2291;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1009) + 1;
			let b = (next() % 797) + 1;
			let programs = [
				format!("async function ag2291_{i}(n) {{ return (await n?.p?.q) ?? {a}; }}"),
				format!("function* gen2291_{i}(x) {{ yield x ?? {a}; yield {b} * 613; }}"),
				format!("class S2291_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S2291_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2291_{i}({{ n = {a} }} = ) {{ return await n?.(")
				} else {
					format!("function d2291_{i}({{ n = {a}, p = {b} }} = {{}}) {{ return (n ?? 0) + (p ?? 308); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2297_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2297_2297;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1013) + 1;
			let b = (next() % 809) + 1;
			let programs = [
				format!("async function ag2297_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen2297_{i}(y) {{ yield y ?? {a}; yield {b} * 617; }}"),
				format!("class S2297_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S2297_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2297_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d2297_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 309); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2303_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2303_2303;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1019) + 1;
			let b = (next() % 811) + 1;
			let programs = [
				format!("async function ag2303_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen2303_{i}(z) {{ yield z ?? {a}; yield {b} * 619; }}"),
				format!("class S2303_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S2303_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2303_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d2303_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 310); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2309_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2309_2309;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1021) + 1;
			let b = (next() % 821) + 1;
			let programs = [
				format!("async function ag2309_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen2309_{i}(a) {{ yield a ?? {a}; yield {b} * 631; }}"),
				format!("class S2309_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S2309_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2309_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d2309_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 311); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2315_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2315_2315;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1031) + 1;
			let b = (next() % 823) + 1;
			let programs = [
				format!("async function ag2315_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen2315_{i}(b) {{ yield b ?? {a}; yield {b} * 641; }}"),
				format!("class S2315_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S2315_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2315_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d2315_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 312); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2321_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2321_2321;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1033) + 1;
			let b = (next() % 827) + 1;
			let programs = [
				format!("async function ag2321_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen2321_{i}(c) {{ yield c ?? {a}; yield {b} * 643; }}"),
				format!("class S2321_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S2321_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2321_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d2321_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 313); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2327_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2327_2327;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1039) + 1;
			let b = (next() % 829) + 1;
			let programs = [
				format!("async function ag2327_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen2327_{i}(d) {{ yield d ?? {a}; yield {b} * 647; }}"),
				format!("class S2327_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S2327_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2327_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d2327_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 317); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2333_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2333_2333;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1049) + 1;
			let b = (next() % 839) + 1;
			let programs = [
				format!("async function ag2333_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2333_{i}(e) {{ yield e ?? {a}; yield {b} * 653; }}"),
				format!("class S2333_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S2333_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2333_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2333_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 319); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2339_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2339_2339;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1051) + 1;
			let b = (next() % 853) + 1;
			let programs = [
				format!("async function ag2339_{i}(z) {{ return (await z?.a?.b) ?? {a}; }}"),
				format!("function* gen2339_{i}(f) {{ yield f ?? {a}; yield {b} * 659; }}"),
				format!("class S2339_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S2339_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2339_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d2339_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 331); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2345_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2345_2345;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1061) + 1;
			let b = (next() % 857) + 1;
			let programs = [
				format!("async function ag2345_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen2345_{i}(g) {{ yield g ?? {a}; yield {b} * 661; }}"),
				format!("class S2345_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S2345_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2345_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d2345_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 337); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2351_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2351_2351;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1063) + 1;
			let b = (next() % 859) + 1;
			let programs = [
				format!("async function ag2351_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen2351_{i}(h) {{ yield h ?? {a}; yield {b} * 673; }}"),
				format!("class S2351_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S2351_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2351_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d2351_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 347); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2357_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2357_2357;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1069) + 1;
			let b = (next() % 863) + 1;
			let programs = [
				format!("async function ag2357_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen2357_{i}(j) {{ yield j ?? {a}; yield {b} * 677; }}"),
				format!("class S2357_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S2357_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2357_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d2357_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 349); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2363_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2363_2363;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1087) + 1;
			let b = (next() % 877) + 1;
			let programs = [
				format!("async function ag2363_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen2363_{i}(k) {{ yield k ?? {a}; yield {b} * 683; }}"),
				format!("class S2363_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S2363_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2363_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d2363_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 353); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2369_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2369_2369;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1091) + 1;
			let b = (next() % 881) + 1;
			let programs = [
				format!("async function ag2369_{i}(j) {{ return (await j?.k?.m) ?? {a}; }}"),
				format!("function* gen2369_{i}(m) {{ yield m ?? {a}; yield {b} * 691; }}"),
				format!("class S2369_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S2369_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2369_{i}({{ j = {a} }} = ) {{ return await j?.(")
				} else {
					format!("function d2369_{i}({{ j = {a}, k = {b} }} = {{}}) {{ return (j ?? 0) + (k ?? 359); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2375_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2375_2375;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1093) + 1;
			let b = (next() % 883) + 1;
			let programs = [
				format!("async function ag2375_{i}(m) {{ return (await m?.n?.p) ?? {a}; }}"),
				format!("function* gen2375_{i}(n) {{ yield n ?? {a}; yield {b} * 701; }}"),
				format!("class S2375_{i} {{ static #n = {a}; static {{ this.#n += {b}; }} static get() {{ return S2375_{i}.#n; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2375_{i}({{ m = {a} }} = ) {{ return await m?.(")
				} else {
					format!("function d2375_{i}({{ m = {a}, n = {b} }} = {{}}) {{ return (m ?? 0) + (n ?? 367); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2381_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2381_2381;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1097) + 1;
			let b = (next() % 887) + 1;
			let programs = [
				format!("async function ag2381_{i}(p) {{ return (await p?.q?.r) ?? {a}; }}"),
				format!("function* gen2381_{i}(p) {{ yield p ?? {a}; yield {b} * 709; }}"),
				format!("class S2381_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S2381_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2381_{i}({{ p = {a} }} = ) {{ return await p?.(")
				} else {
					format!("function d2381_{i}({{ p = {a}, q = {b} }} = {{}}) {{ return (p ?? 0) + (q ?? 373); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2387_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2387_2387;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1103) + 1;
			let b = (next() % 907) + 1;
			let programs = [
				format!("async function ag2387_{i}(r) {{ return (await r?.s?.t) ?? {a}; }}"),
				format!("function* gen2387_{i}(q) {{ yield q ?? {a}; yield {b} * 719; }}"),
				format!("class S2387_{i} {{ static #q = {a}; static {{ this.#q += {b}; }} static get() {{ return S2387_{i}.#q; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2387_{i}({{ r = {a} }} = ) {{ return await r?.(")
				} else {
					format!("function d2387_{i}({{ r = {a}, s = {b} }} = {{}}) {{ return (r ?? 0) + (s ?? 379); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2393_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2393_2393;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1109) + 1;
			let b = (next() % 911) + 1;
			let programs = [
				format!("async function ag2393_{i}(t) {{ return (await t?.u?.v) ?? {a}; }}"),
				format!("function* gen2393_{i}(r) {{ yield r ?? {a}; yield {b} * 727; }}"),
				format!("class S2393_{i} {{ static #r = {a}; static {{ this.#r += {b}; }} static get() {{ return S2393_{i}.#r; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2393_{i}({{ t = {a} }} = ) {{ return await t?.(")
				} else {
					format!("function d2393_{i}({{ t = {a}, u = {b} }} = {{}}) {{ return (t ?? 0) + (u ?? 383); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2399_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2399_2399;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1117) + 1;
			let b = (next() % 919) + 1;
			let programs = [
				format!("async function ag2399_{i}(v) {{ return (await v?.w?.x) ?? {a}; }}"),
				format!("function* gen2399_{i}(s) {{ yield s ?? {a}; yield {b} * 733; }}"),
				format!("class S2399_{i} {{ static #s = {a}; static {{ this.#s += {b}; }} static get() {{ return S2399_{i}.#s; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2399_{i}({{ v = {a} }} = ) {{ return await v?.(")
				} else {
					format!("function d2399_{i}({{ v = {a}, w = {b} }} = {{}}) {{ return (v ?? 0) + (w ?? 389); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2405_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2405_2405;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1123) + 1;
			let b = (next() % 929) + 1;
			let programs = [
				format!("async function ag2405_{i}(x) {{ return (await x?.y?.z) ?? {a}; }}"),
				format!("function* gen2405_{i}(t) {{ yield t ?? {a}; yield {b} * 739; }}"),
				format!("class S2405_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S2405_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2405_{i}({{ x = {a} }} = ) {{ return await x?.(")
				} else {
					format!("function d2405_{i}({{ x = {a}, y = {b} }} = {{}}) {{ return (x ?? 0) + (y ?? 397); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2411_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2411_2411;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1129) + 1;
			let b = (next() % 937) + 1;
			let programs = [
				format!("async function ag2411_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2411_{i}(u) {{ yield u ?? {a}; yield {b} * 743; }}"),
				format!("class S2411_{i} {{ static #u = {a}; static {{ this.#u += {b}; }} static get() {{ return S2411_{i}.#u; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2411_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2411_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 401); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2417_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2417_2417;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1151) + 1;
			let b = (next() % 941) + 1;
			let programs = [
				format!("async function ag2417_{i}(z) {{ return (await z?.a?.b) ?? {a}; }}"),
				format!("function* gen2417_{i}(v) {{ yield v ?? {a}; yield {b} * 751; }}"),
				format!("class S2417_{i} {{ static #v = {a}; static {{ this.#v += {b}; }} static get() {{ return S2417_{i}.#v; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2417_{i}({{ z = {a} }} = ) {{ return await z?.(")
				} else {
					format!("function d2417_{i}({{ z = {a}, a = {b} }} = {{}}) {{ return (z ?? 0) + (a ?? 409); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2423_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2423_2423;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1153) + 1;
			let b = (next() % 947) + 1;
			let programs = [
				format!("async function ag2423_{i}(b) {{ return (await b?.c?.d) ?? {a}; }}"),
				format!("function* gen2423_{i}(w) {{ yield w ?? {a}; yield {b} * 757; }}"),
				format!("class S2423_{i} {{ static #w = {a}; static {{ this.#w += {b}; }} static get() {{ return S2423_{i}.#w; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2423_{i}({{ b = {a} }} = ) {{ return await b?.(")
				} else {
					format!("function d2423_{i}({{ b = {a}, c = {b} }} = {{}}) {{ return (b ?? 0) + (c ?? 419); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2429_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2429_2429;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1163) + 1;
			let b = (next() % 953) + 1;
			let programs = [
				format!("async function ag2429_{i}(d) {{ return (await d?.e?.f) ?? {a}; }}"),
				format!("function* gen2429_{i}(x) {{ yield x ?? {a}; yield {b} * 761; }}"),
				format!("class S2429_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S2429_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2429_{i}({{ d = {a} }} = ) {{ return await d?.(")
				} else {
					format!("function d2429_{i}({{ d = {a}, e = {b} }} = {{}}) {{ return (d ?? 0) + (e ?? 421); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2435_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2435_2435;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1171) + 1;
			let b = (next() % 967) + 1;
			let programs = [
				format!("async function ag2435_{i}(f) {{ return (await f?.g?.h) ?? {a}; }}"),
				format!("function* gen2435_{i}(y) {{ yield y ?? {a}; yield {b} * 769; }}"),
				format!("class S2435_{i} {{ static #y = {a}; static {{ this.#y += {b}; }} static get() {{ return S2435_{i}.#y; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2435_{i}({{ f = {a} }} = ) {{ return await f?.(")
				} else {
					format!("function d2435_{i}({{ f = {a}, g = {b} }} = {{}}) {{ return (f ?? 0) + (g ?? 431); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2441_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2441_2441;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1181) + 1;
			let b = (next() % 971) + 1;
			let programs = [
				format!("async function ag2441_{i}(h) {{ return (await h?.j?.k) ?? {a}; }}"),
				format!("function* gen2441_{i}(z) {{ yield z ?? {a}; yield {b} * 773; }}"),
				format!("class S2441_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S2441_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2441_{i}({{ h = {a} }} = ) {{ return await h?.(")
				} else {
					format!("function d2441_{i}({{ h = {a}, j = {b} }} = {{}}) {{ return (h ?? 0) + (j ?? 433); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2447_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2447_2447;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1187) + 1;
			let b = (next() % 977) + 1;
			let programs = [
				format!("async function ag2447_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen2447_{i}(a) {{ yield a ?? {a}; yield {b} * 787; }}"),
				format!("class S2447_{i} {{ static #a = {a}; static {{ this.#a += {b}; }} static get() {{ return S2447_{i}.#a; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2447_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d2447_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 439); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2453_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2453_2453;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1193) + 1;
			let b = (next() % 983) + 1;
			let programs = [
				format!("async function ag2453_{i}(n) {{ return (await n?.p?.q) ?? {a}; }}"),
				format!("function* gen2453_{i}(b) {{ yield b ?? {a}; yield {b} * 797; }}"),
				format!("class S2453_{i} {{ static #b = {a}; static {{ this.#b += {b}; }} static get() {{ return S2453_{i}.#b; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2453_{i}({{ n = {a} }} = ) {{ return await n?.(")
				} else {
					format!("function d2453_{i}({{ n = {a}, p = {b} }} = {{}}) {{ return (n ?? 0) + (p ?? 443); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2459_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2459_2459;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1201) + 1;
			let b = (next() % 991) + 1;
			let programs = [
				format!("async function ag2459_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen2459_{i}(c) {{ yield c ?? {a}; yield {b} * 809; }}"),
				format!("class S2459_{i} {{ static #c = {a}; static {{ this.#c += {b}; }} static get() {{ return S2459_{i}.#c; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2459_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d2459_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 449); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2465_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2465_2465;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1213) + 1;
			let b = (next() % 997) + 1;
			let programs = [
				format!("async function ag2465_{i}(s) {{ return (await s?.t?.u) ?? {a}; }}"),
				format!("function* gen2465_{i}(d) {{ yield d ?? {a}; yield {b} * 811; }}"),
				format!("class S2465_{i} {{ static #d = {a}; static {{ this.#d += {b}; }} static get() {{ return S2465_{i}.#d; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2465_{i}({{ s = {a} }} = ) {{ return await s?.(")
				} else {
					format!("function d2465_{i}({{ s = {a}, t = {b} }} = {{}}) {{ return (s ?? 0) + (t ?? 457); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2471_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2471_2471;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1217) + 1;
			let b = (next() % 1009) + 1;
			let programs = [
				format!("async function ag2471_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen2471_{i}(e) {{ yield e ?? {a}; yield {b} * 821; }}"),
				format!("class S2471_{i} {{ static #e = {a}; static {{ this.#e += {b}; }} static get() {{ return S2471_{i}.#e; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2471_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d2471_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 461); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2477_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2477_2477;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1223) + 1;
			let b = (next() % 1013) + 1;
			let programs = [
				format!("async function ag2477_{i}(w) {{ return (await w?.x?.y) ?? {a}; }}"),
				format!("function* gen2477_{i}(f) {{ yield f ?? {a}; yield {b} * 823; }}"),
				format!("class S2477_{i} {{ static #f = {a}; static {{ this.#f += {b}; }} static get() {{ return S2477_{i}.#f; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2477_{i}({{ w = {a} }} = ) {{ return await w?.(")
				} else {
					format!("function d2477_{i}({{ w = {a}, x = {b} }} = {{}}) {{ return (w ?? 0) + (x ?? 463); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2483_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2483_2483;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1229) + 1;
			let b = (next() % 1019) + 1;
			let programs = [
				format!("async function ag2483_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2483_{i}(g) {{ yield g ?? {a}; yield {b} * 827; }}"),
				format!("class S2483_{i} {{ static #g = {a}; static {{ this.#g += {b}; }} static get() {{ return S2483_{i}.#g; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2483_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2483_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 467); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2489_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2489_2489;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1231) + 1;
			let b = (next() % 1021) + 1;
			let programs = [
				format!("async function ag2489_{i}(a) {{ return (await a?.b?.c) ?? {a}; }}"),
				format!("function* gen2489_{i}(h) {{ yield h ?? {a}; yield {b} * 829; }}"),
				format!("class S2489_{i} {{ static #h = {a}; static {{ this.#h += {b}; }} static get() {{ return S2489_{i}.#h; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2489_{i}({{ a = {a} }} = ) {{ return await a?.(")
				} else {
					format!("function d2489_{i}({{ a = {a}, b = {b} }} = {{}}) {{ return (a ?? 0) + (b ?? 479); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2495_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2495_2495;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1237) + 1;
			let b = (next() % 1031) + 1;
			let programs = [
				format!("async function ag2495_{i}(c) {{ return (await c?.d?.e) ?? {a}; }}"),
				format!("function* gen2495_{i}(j) {{ yield j ?? {a}; yield {b} * 839; }}"),
				format!("class S2495_{i} {{ static #j = {a}; static {{ this.#j += {b}; }} static get() {{ return S2495_{i}.#j; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2495_{i}({{ c = {a} }} = ) {{ return await c?.(")
				} else {
					format!("function d2495_{i}({{ c = {a}, d = {b} }} = {{}}) {{ return (c ?? 0) + (d ?? 487); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2501_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2501_2501;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1249) + 1;
			let b = (next() % 1033) + 1;
			let programs = [
				format!("async function ag2501_{i}(e) {{ return (await e?.f?.g) ?? {a}; }}"),
				format!("function* gen2501_{i}(k) {{ yield k ?? {a}; yield {b} * 853; }}"),
				format!("class S2501_{i} {{ static #k = {a}; static {{ this.#k += {b}; }} static get() {{ return S2501_{i}.#k; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2501_{i}({{ e = {a} }} = ) {{ return await e?.(")
				} else {
					format!("function d2501_{i}({{ e = {a}, f = {b} }} = {{}}) {{ return (e ?? 0) + (f ?? 491); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2507_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2507_2507;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1259) + 1;
			let b = (next() % 1039) + 1;
			let programs = [
				format!("async function ag2507_{i}(g) {{ return (await g?.h?.j) ?? {a}; }}"),
				format!("function* gen2507_{i}(m) {{ yield m ?? {a}; yield {b} * 857; }}"),
				format!("class S2507_{i} {{ static #m = {a}; static {{ this.#m += {b}; }} static get() {{ return S2507_{i}.#m; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2507_{i}({{ g = {a} }} = ) {{ return await g?.(")
				} else {
					format!("function d2507_{i}({{ g = {a}, h = {b} }} = {{}}) {{ return (g ?? 0) + (h ?? 499); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2513_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2513_2513;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1265) + 1;
			let b = (next() % 1045) + 1;
			let programs = [
				format!("async function ag2513_{i}(k) {{ return (await k?.m?.n) ?? {a}; }}"),
				format!("function* gen2513_{i}(p) {{ yield p ?? {a}; yield {b} * 863; }}"),
				format!("class S2513_{i} {{ static #p = {a}; static {{ this.#p += {b}; }} static get() {{ return S2513_{i}.#p; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2513_{i}({{ k = {a} }} = ) {{ return await k?.(")
				} else {
					format!("function d2513_{i}({{ k = {a}, m = {b} }} = {{}}) {{ return (k ?? 0) + (m ?? 505); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2519_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2519_2519;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1271) + 1;
			let b = (next() % 1051) + 1;
			let programs = [
				format!("async function ag2519_{i}(q) {{ return (await q?.r?.s) ?? {a}; }}"),
				format!("function* gen2519_{i}(t) {{ yield t ?? {a}; yield {b} * 869; }}"),
				format!("class S2519_{i} {{ static #t = {a}; static {{ this.#t += {b}; }} static get() {{ return S2519_{i}.#t; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2519_{i}({{ q = {a} }} = ) {{ return await q?.(")
				} else {
					format!("function d2519_{i}({{ q = {a}, r = {b} }} = {{}}) {{ return (q ?? 0) + (r ?? 511); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2525_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2525_2525;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1277) + 1;
			let b = (next() % 1057) + 1;
			let programs = [
				format!("async function ag2525_{i}(u) {{ return (await u?.v?.w) ?? {a}; }}"),
				format!("function* gen2525_{i}(x) {{ yield x ?? {a}; yield {b} * 875; }}"),
				format!("class S2525_{i} {{ static #x = {a}; static {{ this.#x += {b}; }} static get() {{ return S2525_{i}.#x; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2525_{i}({{ u = {a} }} = ) {{ return await u?.(")
				} else {
					format!("function d2525_{i}({{ u = {a}, v = {b} }} = {{}}) {{ return (u ?? 0) + (v ?? 517); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2531_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2531_2531;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1283) + 1;
			let b = (next() % 1063) + 1;
			let programs = [
				format!("async function ag2531_{i}(y) {{ return (await y?.z?.a) ?? {a}; }}"),
				format!("function* gen2531_{i}(z) {{ yield z ?? {a}; yield {b} * 881; }}"),
				format!("class S2531_{i} {{ static #z = {a}; static {{ this.#z += {b}; }} static get() {{ return S2531_{i}.#z; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2531_{i}({{ y = {a} }} = ) {{ return await y?.(")
				} else {
					format!("function d2531_{i}({{ y = {a}, z = {b} }} = {{}}) {{ return (y ?? 0) + (z ?? 523); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2537_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2537_2537;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1289) + 1;
			let b = (next() % 1069) + 1;
			let programs = [
				format!("async function ag2537_{i}(a1) {{ return (await a1?.b1?.c1) ?? {a}; }}"),
				format!("function* gen2537_{i}(b1) {{ yield b1 ?? {a}; yield {b} * 887; }}"),
				format!("class S2537_{i} {{ static #b1 = {a}; static {{ this.#b1 += {b}; }} static get() {{ return S2537_{i}.#b1; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2537_{i}({{ a1 = {a} }} = ) {{ return await a1?.(")
				} else {
					format!("function d2537_{i}({{ a1 = {a}, b1 = {b} }} = {{}}) {{ return (a1 ?? 0) + (b1 ?? 529); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2543_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2543_2543;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1295) + 1;
			let b = (next() % 1075) + 1;
			let programs = [
				format!("async function ag2543_{i}(c2) {{ return (await c2?.d2?.e2) ?? {a}; }}"),
				format!("function* gen2543_{i}(d2) {{ yield d2 ?? {a}; yield {b} * 893; }}"),
				format!("class S2543_{i} {{ static #d2 = {a}; static {{ this.#d2 += {b}; }} static get() {{ return S2543_{i}.#d2; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2543_{i}({{ c2 = {a} }} = ) {{ return await c2?.(")
				} else {
					format!("function d2543_{i}({{ c2 = {a}, d2 = {b} }} = {{}}) {{ return (c2 ?? 0) + (d2 ?? 535); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2549_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2549_2549;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1301) + 1;
			let b = (next() % 1081) + 1;
			let programs = [
				format!("async function ag2549_{i}(e3) {{ return (await e3?.f3?.g3) ?? {a}; }}"),
				format!("function* gen2549_{i}(f3) {{ yield f3 ?? {a}; yield {b} * 899; }}"),
				format!("class S2549_{i} {{ static #f3 = {a}; static {{ this.#f3 += {b}; }} static get() {{ return S2549_{i}.#f3; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2549_{i}({{ e3 = {a} }} = ) {{ return await e3?.(")
				} else {
					format!("function d2549_{i}({{ e3 = {a}, f3 = {b} }} = {{}}) {{ return (e3 ?? 0) + (f3 ?? 541); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2555_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2555_2555;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1307) + 1;
			let b = (next() % 1087) + 1;
			let programs = [
				format!("async function ag2555_{i}(g4) {{ return (await g4?.h4?.j4) ?? {a}; }}"),
				format!("function* gen2555_{i}(h4) {{ yield h4 ?? {a}; yield {b} * 907; }}"),
				format!("class S2555_{i} {{ static #h4 = {a}; static {{ this.#h4 += {b}; }} static get() {{ return S2555_{i}.#h4; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2555_{i}({{ g4 = {a} }} = ) {{ return await g4?.(")
				} else {
					format!("function d2555_{i}({{ g4 = {a}, h4 = {b} }} = {{}}) {{ return (g4 ?? 0) + (h4 ?? 547); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2561_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2561_2561;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1313) + 1;
			let b = (next() % 1093) + 1;
			let programs = [
				format!("async function ag2561_{i}(k5) {{ return (await k5?.m5?.n5) ?? {a}; }}"),
				format!("function* gen2561_{i}(m5) {{ yield m5 ?? {a}; yield {b} * 911; }}"),
				format!("class S2561_{i} {{ static #m5 = {a}; static {{ this.#m5 += {b}; }} static get() {{ return S2561_{i}.#m5; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2561_{i}({{ k5 = {a} }} = ) {{ return await k5?.(")
				} else {
					format!("function d2561_{i}({{ k5 = {a}, m5 = {b} }} = {{}}) {{ return (k5 ?? 0) + (m5 ?? 553); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2567_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2567_2567;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1319) + 1;
			let b = (next() % 1099) + 1;
			let programs = [
				format!("async function ag2567_{i}(q6) {{ return (await q6?.r6?.s6) ?? {a}; }}"),
				format!("function* gen2567_{i}(r6) {{ yield r6 ?? {a}; yield {b} * 919; }}"),
				format!("class S2567_{i} {{ static #r6 = {a}; static {{ this.#r6 += {b}; }} static get() {{ return S2567_{i}.#r6; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2567_{i}({{ q6 = {a} }} = ) {{ return await q6?.(")
				} else {
					format!("function d2567_{i}({{ q6 = {a}, r6 = {b} }} = {{}}) {{ return (q6 ?? 0) + (r6 ?? 559); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2573_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2573_2573;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1325) + 1;
			let b = (next() % 1105) + 1;
			let programs = [
				format!("async function ag2573_{i}(u7) {{ return (await u7?.v7?.w7) ?? {a}; }}"),
				format!("function* gen2573_{i}(v7) {{ yield v7 ?? {a}; yield {b} * 929; }}"),
				format!("class S2573_{i} {{ static #v7 = {a}; static {{ this.#v7 += {b}; }} static get() {{ return S2573_{i}.#v7; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2573_{i}({{ u7 = {a} }} = ) {{ return await u7?.(")
				} else {
					format!("function d2573_{i}({{ u7 = {a}, v7 = {b} }} = {{}}) {{ return (u7 ?? 0) + (v7 ?? 565); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2579_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2579_2579;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1331) + 1;
			let b = (next() % 1111) + 1;
			let programs = [
				format!("async function ag2579_{i}(y8) {{ return (await y8?.z8?.a8) ?? {a}; }}"),
				format!("function* gen2579_{i}(z8) {{ yield z8 ?? {a}; yield {b} * 937; }}"),
				format!("class S2579_{i} {{ static #z8 = {a}; static {{ this.#z8 += {b}; }} static get() {{ return S2579_{i}.#z8; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2579_{i}({{ y8 = {a} }} = ) {{ return await y8?.(")
				} else {
					format!("function d2579_{i}({{ y8 = {a}, z8 = {b} }} = {{}}) {{ return (y8 ?? 0) + (z8 ?? 571); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2585_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2585_2585;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1337) + 1;
			let b = (next() % 1117) + 1;
			let programs = [
				format!("async function ag2585_{i}(a9) {{ return (await a9?.b9?.c9) ?? {a}; }}"),
				format!("function* gen2585_{i}(b9) {{ yield b9 ?? {a}; yield {b} * 941; }}"),
				format!("class S2585_{i} {{ static #b9 = {a}; static {{ this.#b9 += {b}; }} static get() {{ return S2585_{i}.#b9; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2585_{i}({{ a9 = {a} }} = ) {{ return await a9?.(")
				} else {
					format!("function d2585_{i}({{ a9 = {a}, b9 = {b} }} = {{}}) {{ return (a9 ?? 0) + (b9 ?? 577); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2591_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2591_2591;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1343) + 1;
			let b = (next() % 1123) + 1;
			let programs = [
				format!("async function ag2591_{i}(c9) {{ return (await c9?.d9?.e9) ?? {a}; }}"),
				format!("function* gen2591_{i}(d9) {{ yield d9 ?? {a}; yield {b} * 947; }}"),
				format!("class S2591_{i} {{ static #d9 = {a}; static {{ this.#d9 += {b}; }} static get() {{ return S2591_{i}.#d9; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2591_{i}({{ c9 = {a} }} = ) {{ return await c9?.(")
				} else {
					format!("function d2591_{i}({{ c9 = {a}, d9 = {b} }} = {{}}) {{ return (c9 ?? 0) + (d9 ?? 583); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2597_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2597_2597;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1349) + 1;
			let b = (next() % 1129) + 1;
			let programs = [
				format!("async function ag2597_{i}(e10) {{ return (await e10?.f10?.g10) ?? {a}; }}"),
				format!("function* gen2597_{i}(f10) {{ yield f10 ?? {a}; yield {b} * 953; }}"),
				format!("class S2597_{i} {{ static #f10 = {a}; static {{ this.#f10 += {b}; }} static get() {{ return S2597_{i}.#f10; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2597_{i}({{ e10 = {a} }} = ) {{ return await e10?.(")
				} else {
					format!("function d2597_{i}({{ e10 = {a}, f10 = {b} }} = {{}}) {{ return (e10 ?? 0) + (f10 ?? 589); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2603_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2603_2603;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1355) + 1;
			let b = (next() % 1135) + 1;
			let programs = [
				format!("async function ag2603_{i}(g11) {{ return (await g11?.h11?.j11) ?? {a}; }}"),
				format!("function* gen2603_{i}(h11) {{ yield h11 ?? {a}; yield {b} * 967; }}"),
				format!("class S2603_{i} {{ static #h11 = {a}; static {{ this.#h11 += {b}; }} static get() {{ return S2603_{i}.#h11; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2603_{i}({{ g11 = {a} }} = ) {{ return await g11?.(")
				} else {
					format!("function d2603_{i}({{ g11 = {a}, h11 = {b} }} = {{}}) {{ return (g11 ?? 0) + (h11 ?? 595); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2609_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2609_2609;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1361) + 1;
			let b = (next() % 1141) + 1;
			let programs = [
				format!("async function ag2609_{i}(k12) {{ return (await k12?.m12?.n12) ?? {a}; }}"),
				format!("function* gen2609_{i}(m12) {{ yield m12 ?? {a}; yield {b} * 971; }}"),
				format!("class S2609_{i} {{ static #m12 = {a}; static {{ this.#m12 += {b}; }} static get() {{ return S2609_{i}.#m12; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2609_{i}({{ k12 = {a} }} = ) {{ return await k12?.(")
				} else {
					format!("function d2609_{i}({{ k12 = {a}, m12 = {b} }} = {{}}) {{ return (k12 ?? 0) + (m12 ?? 601); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2615_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2615_2615;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1367) + 1;
			let b = (next() % 1147) + 1;
			let programs = [
				format!("async function ag2615_{i}(q13) {{ return (await q13?.r13?.s13) ?? {a}; }}"),
				format!("function* gen2615_{i}(r13) {{ yield r13 ?? {a}; yield {b} * 977; }}"),
				format!("class S2615_{i} {{ static #r13 = {a}; static {{ this.#r13 += {b}; }} static get() {{ return S2615_{i}.#r13; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2615_{i}({{ q13 = {a} }} = ) {{ return await q13?.(")
				} else {
					format!("function d2615_{i}({{ q13 = {a}, r13 = {b} }} = {{}}) {{ return (q13 ?? 0) + (r13 ?? 607); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2621_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2621_2621;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1373) + 1;
			let b = (next() % 1153) + 1;
			let programs = [
				format!("async function ag2621_{i}(u14) {{ return (await u14?.v14?.w14) ?? {a}; }}"),
				format!("function* gen2621_{i}(v14) {{ yield v14 ?? {a}; yield {b} * 983; }}"),
				format!("class S2621_{i} {{ static #v14 = {a}; static {{ this.#v14 += {b}; }} static get() {{ return S2621_{i}.#v14; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2621_{i}({{ u14 = {a} }} = ) {{ return await u14?.(")
				} else {
					format!("function d2621_{i}({{ u14 = {a}, v14 = {b} }} = {{}}) {{ return (u14 ?? 0) + (v14 ?? 613); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2627_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2627_2627;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1379) + 1;
			let b = (next() % 1159) + 1;
			let programs = [
				format!("async function ag2627_{i}(y15) {{ return (await y15?.z15?.a15) ?? {a}; }}"),
				format!("function* gen2627_{i}(z15) {{ yield z15 ?? {a}; yield {b} * 991; }}"),
				format!("class S2627_{i} {{ static #z15 = {a}; static {{ this.#z15 += {b}; }} static get() {{ return S2627_{i}.#z15; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2627_{i}({{ y15 = {a} }} = ) {{ return await y15?.(")
				} else {
					format!("function d2627_{i}({{ y15 = {a}, z15 = {b} }} = {{}}) {{ return (y15 ?? 0) + (z15 ?? 619); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2633_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2633_2633;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1385) + 1;
			let b = (next() % 1165) + 1;
			let programs = [
				format!("async function ag2633_{i}(a16) {{ return (await a16?.b16?.c16) ?? {a}; }}"),
				format!("function* gen2633_{i}(b16) {{ yield b16 ?? {a}; yield {b} * 997; }}"),
				format!("class S2633_{i} {{ static #b16 = {a}; static {{ this.#b16 += {b}; }} static get() {{ return S2633_{i}.#b16; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2633_{i}({{ a16 = {a} }} = ) {{ return await a16?.(")
				} else {
					format!("function d2633_{i}({{ a16 = {a}, b16 = {b} }} = {{}}) {{ return (a16 ?? 0) + (b16 ?? 625); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2639_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2639_2639;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1391) + 1;
			let b = (next() % 1171) + 1;
			let programs = [
				format!("async function ag2639_{i}(c17) {{ return (await c17?.d17?.e17) ?? {a}; }}"),
				format!("function* gen2639_{i}(d17) {{ yield d17 ?? {a}; yield {b} * 1009; }}"),
				format!("class S2639_{i} {{ static #d17 = {a}; static {{ this.#d17 += {b}; }} static get() {{ return S2639_{i}.#d17; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2639_{i}({{ c17 = {a} }} = ) {{ return await c17?.(")
				} else {
					format!("function d2639_{i}({{ c17 = {a}, d17 = {b} }} = {{}}) {{ return (c17 ?? 0) + (d17 ?? 631); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2645_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2645_2645;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1397) + 1;
			let b = (next() % 1177) + 1;
			let programs = [
				format!("async function ag2645_{i}(e18) {{ return (await e18?.f18?.g18) ?? {a}; }}"),
				format!("function* gen2645_{i}(f18) {{ yield f18 ?? {a}; yield {b} * 1013; }}"),
				format!("class S2645_{i} {{ static #f18 = {a}; static {{ this.#f18 += {b}; }} static get() {{ return S2645_{i}.#f18; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2645_{i}({{ e18 = {a} }} = ) {{ return await e18?.(")
				} else {
					format!("function d2645_{i}({{ e18 = {a}, f18 = {b} }} = {{}}) {{ return (e18 ?? 0) + (f18 ?? 637); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2651_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2651_2651;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1403) + 1;
			let b = (next() % 1183) + 1;
			let programs = [
				format!("async function ag2651_{i}(g19) {{ return (await g19?.h19?.j19) ?? {a}; }}"),
				format!("function* gen2651_{i}(h19) {{ yield h19 ?? {a}; yield {b} * 1019; }}"),
				format!("class S2651_{i} {{ static #h19 = {a}; static {{ this.#h19 += {b}; }} static get() {{ return S2651_{i}.#h19; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2651_{i}({{ g19 = {a} }} = ) {{ return await g19?.(")
				} else {
					format!("function d2651_{i}({{ g19 = {a}, h19 = {b} }} = {{}}) {{ return (g19 ?? 0) + (h19 ?? 643); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2657_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2657_2657;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1409) + 1;
			let b = (next() % 1189) + 1;
			let programs = [
				format!("async function ag2657_{i}(k20) {{ return (await k20?.m20?.n20) ?? {a}; }}"),
				format!("function* gen2657_{i}(m20) {{ yield m20 ?? {a}; yield {b} * 1021; }}"),
				format!("class S2657_{i} {{ static #m20 = {a}; static {{ this.#m20 += {b}; }} static get() {{ return S2657_{i}.#m20; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2657_{i}({{ k20 = {a} }} = ) {{ return await k20?.(")
				} else {
					format!("function d2657_{i}({{ k20 = {a}, m20 = {b} }} = {{}}) {{ return (k20 ?? 0) + (m20 ?? 649); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2663_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2663_2663;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1415) + 1;
			let b = (next() % 1195) + 1;
			let programs = [
				format!("async function ag2663_{i}(q21) {{ return (await q21?.r21?.s21) ?? {a}; }}"),
				format!("function* gen2663_{i}(r21) {{ yield r21 ?? {a}; yield {b} * 1031; }}"),
				format!("class S2663_{i} {{ static #r21 = {a}; static {{ this.#r21 += {b}; }} static get() {{ return S2663_{i}.#r21; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2663_{i}({{ q21 = {a} }} = ) {{ return await q21?.(")
				} else {
					format!("function d2663_{i}({{ q21 = {a}, r21 = {b} }} = {{}}) {{ return (q21 ?? 0) + (r21 ?? 655); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2669_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2669_2669;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1421) + 1;
			let b = (next() % 1201) + 1;
			let programs = [
				format!("async function ag2669_{i}(u22) {{ return (await u22?.v22?.w22) ?? {a}; }}"),
				format!("function* gen2669_{i}(v22) {{ yield v22 ?? {a}; yield {b} * 1033; }}"),
				format!("class S2669_{i} {{ static #v22 = {a}; static {{ this.#v22 += {b}; }} static get() {{ return S2669_{i}.#v22; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2669_{i}({{ u22 = {a} }} = ) {{ return await u22?.(")
				} else {
					format!("function d2669_{i}({{ u22 = {a}, v22 = {b} }} = {{}}) {{ return (u22 ?? 0) + (v22 ?? 661); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2675_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2675_2675;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1427) + 1;
			let b = (next() % 1207) + 1;
			let programs = [
				format!("async function ag2675_{i}(y23) {{ return (await y23?.z23?.a23) ?? {a}; }}"),
				format!("function* gen2675_{i}(z23) {{ yield z23 ?? {a}; yield {b} * 1039; }}"),
				format!("class S2675_{i} {{ static #z23 = {a}; static {{ this.#z23 += {b}; }} static get() {{ return S2675_{i}.#z23; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2675_{i}({{ y23 = {a} }} = ) {{ return await y23?.(")
				} else {
					format!("function d2675_{i}({{ y23 = {a}, z23 = {b} }} = {{}}) {{ return (y23 ?? 0) + (z23 ?? 667); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2681_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2681_2681;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1433) + 1;
			let b = (next() % 1213) + 1;
			let programs = [
				format!("async function ag2681_{i}(a24) {{ return (await a24?.b24?.c24) ?? {a}; }}"),
				format!("function* gen2681_{i}(b24) {{ yield b24 ?? {a}; yield {b} * 1049; }}"),
				format!("class S2681_{i} {{ static #b24 = {a}; static {{ this.#b24 += {b}; }} static get() {{ return S2681_{i}.#b24; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2681_{i}({{ a24 = {a} }} = ) {{ return await a24?.(")
				} else {
					format!("function d2681_{i}({{ a24 = {a}, b24 = {b} }} = {{}}) {{ return (a24 ?? 0) + (b24 ?? 673); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2687_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2687_2687;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1439) + 1;
			let b = (next() % 1219) + 1;
			let programs = [
				format!("async function ag2687_{i}(a30) {{ return (await a30?.b30?.c30) ?? {a}; }}"),
				format!("function* gen2687_{i}(b30) {{ yield b30 ?? {a}; yield {b} * 1055; }}"),
				format!("class S2687_{i} {{ static #b30 = {a}; static {{ this.#b30 += {b}; }} static get() {{ return S2687_{i}.#b30; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2687_{i}({{ a30 = {a} }} = ) {{ return await a30?.(")
				} else {
					format!("function d2687_{i}({{ a30 = {a}, b30 = {b} }} = {{}}) {{ return (a30 ?? 0) + (b30 ?? 679); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2693_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2693_2693;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1445) + 1;
			let b = (next() % 1225) + 1;
			let programs = [
				format!("async function ag2693_{i}(a36) {{ return (await a36?.b36?.c36) ?? {a}; }}"),
				format!("function* gen2693_{i}(b36) {{ yield b36 ?? {a}; yield {b} * 1061; }}"),
				format!("class S2693_{i} {{ static #b36 = {a}; static {{ this.#b36 += {b}; }} static get() {{ return S2693_{i}.#b36; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2693_{i}({{ a36 = {a} }} = ) {{ return await a36?.(")
				} else {
					format!("function d2693_{i}({{ a36 = {a}, b36 = {b} }} = {{}}) {{ return (a36 ?? 0) + (b36 ?? 685); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2699_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2699_2699;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1451) + 1;
			let b = (next() % 1231) + 1;
			let programs = [
				format!("async function ag2699_{i}(a42) {{ return (await a42?.b42?.c42) ?? {a}; }}"),
				format!("function* gen2699_{i}(b42) {{ yield b42 ?? {a}; yield {b} * 1067; }}"),
				format!("class S2699_{i} {{ static #b42 = {a}; static {{ this.#b42 += {b}; }} static get() {{ return S2699_{i}.#b42; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2699_{i}({{ a42 = {a} }} = ) {{ return await a42?.(")
				} else {
					format!("function d2699_{i}({{ a42 = {a}, b42 = {b} }} = {{}}) {{ return (a42 ?? 0) + (b42 ?? 691); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2705_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2705_2705;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1457) + 1;
			let b = (next() % 1237) + 1;
			let programs = [
				format!("async function ag2705_{i}(a48) {{ return (await a48?.b48?.c48) ?? {a}; }}"),
				format!("function* gen2705_{i}(b48) {{ yield b48 ?? {a}; yield {b} * 1073; }}"),
				format!("class S2705_{i} {{ static #b48 = {a}; static {{ this.#b48 += {b}; }} static get() {{ return S2705_{i}.#b48; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2705_{i}({{ a48 = {a} }} = ) {{ return await a48?.(")
				} else {
					format!("function d2705_{i}({{ a48 = {a}, b48 = {b} }} = {{}}) {{ return (a48 ?? 0) + (b48 ?? 697); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2711_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2711_2711;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1463) + 1;
			let b = (next() % 1243) + 1;
			let programs = [
				format!("async function ag2711_{i}(a54) {{ return (await a54?.b54?.c54) ?? {a}; }}"),
				format!("function* gen2711_{i}(b54) {{ yield b54 ?? {a}; yield {b} * 1079; }}"),
				format!("class S2711_{i} {{ static #b54 = {a}; static {{ this.#b54 += {b}; }} static get() {{ return S2711_{i}.#b54; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2711_{i}({{ a54 = {a} }} = ) {{ return await a54?.(")
				} else {
					format!("function d2711_{i}({{ a54 = {a}, b54 = {b} }} = {{}}) {{ return (a54 ?? 0) + (b54 ?? 703); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2717_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2717_2717;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1469) + 1;
			let b = (next() % 1249) + 1;
			let programs = [
				format!("async function ag2717_{i}(a60) {{ return (await a60?.b60?.c60) ?? {a}; }}"),
				format!("function* gen2717_{i}(b60) {{ yield b60 ?? {a}; yield {b} * 1085; }}"),
				format!("class S2717_{i} {{ static #b60 = {a}; static {{ this.#b60 += {b}; }} static get() {{ return S2717_{i}.#b60; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2717_{i}({{ a60 = {a} }} = ) {{ return await a60?.(")
				} else {
					format!("function d2717_{i}({{ a60 = {a}, b60 = {b} }} = {{}}) {{ return (a60 ?? 0) + (b60 ?? 709); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2723_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2723_2723;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1475) + 1;
			let b = (next() % 1255) + 1;
			let programs = [
				format!("async function ag2723_{i}(a66) {{ return (await a66?.b66?.c66) ?? {a}; }}"),
				format!("function* gen2723_{i}(b66) {{ yield b66 ?? {a}; yield {b} * 1091; }}"),
				format!("class S2723_{i} {{ static #b66 = {a}; static {{ this.#b66 += {b}; }} static get() {{ return S2723_{i}.#b66; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2723_{i}({{ a66 = {a} }} = ) {{ return await a66?.(")
				} else {
					format!("function d2723_{i}({{ a66 = {a}, b66 = {b} }} = {{}}) {{ return (a66 ?? 0) + (b66 ?? 715); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2729_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2729_2729;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1481) + 1;
			let b = (next() % 1261) + 1;
			let programs = [
				format!("async function ag2729_{i}(a72) {{ return (await a72?.b72?.c72) ?? {a}; }}"),
				format!("function* gen2729_{i}(b72) {{ yield b72 ?? {a}; yield {b} * 1097; }}"),
				format!("class S2729_{i} {{ static #b72 = {a}; static {{ this.#b72 += {b}; }} static get() {{ return S2729_{i}.#b72; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2729_{i}({{ a72 = {a} }} = ) {{ return await a72?.(")
				} else {
					format!("function d2729_{i}({{ a72 = {a}, b72 = {b} }} = {{}}) {{ return (a72 ?? 0) + (b72 ?? 721); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2735_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2735_2735;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1487) + 1;
			let b = (next() % 1267) + 1;
			let programs = [
				format!("async function ag2735_{i}(a78) {{ return (await a78?.b78?.c78) ?? {a}; }}"),
				format!("function* gen2735_{i}(b78) {{ yield b78 ?? {a}; yield {b} * 1103; }}"),
				format!("class S2735_{i} {{ static #b78 = {a}; static {{ this.#b78 += {b}; }} static get() {{ return S2735_{i}.#b78; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2735_{i}({{ a78 = {a} }} = ) {{ return await a78?.(")
				} else {
					format!("function d2735_{i}({{ a78 = {a}, b78 = {b} }} = {{}}) {{ return (a78 ?? 0) + (b78 ?? 727); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2741_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2741_2741;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1493) + 1;
			let b = (next() % 1273) + 1;
			let programs = [
				format!("async function ag2741_{i}(a84) {{ return (await a84?.b84?.c84) ?? {a}; }}"),
				format!("function* gen2741_{i}(b84) {{ yield b84 ?? {a}; yield {b} * 1109; }}"),
				format!("class S2741_{i} {{ static #b84 = {a}; static {{ this.#b84 += {b}; }} static get() {{ return S2741_{i}.#b84; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2741_{i}({{ a84 = {a} }} = ) {{ return await a84?.(")
				} else {
					format!("function d2741_{i}({{ a84 = {a}, b84 = {b} }} = {{}}) {{ return (a84 ?? 0) + (b84 ?? 733); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2747_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2747_2747;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1499) + 1;
			let b = (next() % 1279) + 1;
			let programs = [
				format!("async function ag2747_{i}(a90) {{ return (await a90?.b90?.c90) ?? {a}; }}"),
				format!("function* gen2747_{i}(b90) {{ yield b90 ?? {a}; yield {b} * 1115; }}"),
				format!("class S2747_{i} {{ static #b90 = {a}; static {{ this.#b90 += {b}; }} static get() {{ return S2747_{i}.#b90; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2747_{i}({{ a90 = {a} }} = ) {{ return await a90?.(")
				} else {
					format!("function d2747_{i}({{ a90 = {a}, b90 = {b} }} = {{}}) {{ return (a90 ?? 0) + (b90 ?? 739); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2753_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2753_2753;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1505) + 1;
			let b = (next() % 1285) + 1;
			let programs = [
				format!("async function ag2753_{i}(a96) {{ return (await a96?.b96?.c96) ?? {a}; }}"),
				format!("function* gen2753_{i}(b96) {{ yield b96 ?? {a}; yield {b} * 1121; }}"),
				format!("class S2753_{i} {{ static #b96 = {a}; static {{ this.#b96 += {b}; }} static get() {{ return S2753_{i}.#b96; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2753_{i}({{ a96 = {a} }} = ) {{ return await a96?.(")
				} else {
					format!("function d2753_{i}({{ a96 = {a}, b96 = {b} }} = {{}}) {{ return (a96 ?? 0) + (b96 ?? 745); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2759_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2759_2759;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1511) + 1;
			let b = (next() % 1291) + 1;
			let programs = [
				format!("async function ag2759_{i}(a102) {{ return (await a102?.b102?.c102) ?? {a}; }}"),
				format!("function* gen2759_{i}(b102) {{ yield b102 ?? {a}; yield {b} * 1127; }}"),
				format!("class S2759_{i} {{ static #b102 = {a}; static {{ this.#b102 += {b}; }} static get() {{ return S2759_{i}.#b102; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2759_{i}({{ a102 = {a} }} = ) {{ return await a102?.(")
				} else {
					format!("function d2759_{i}({{ a102 = {a}, b102 = {b} }} = {{}}) {{ return (a102 ?? 0) + (b102 ?? 751); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2765_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2765_2765;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1517) + 1;
			let b = (next() % 1297) + 1;
			let programs = [
				format!("async function ag2765_{i}(a108) {{ return (await a108?.b108?.c108) ?? {a}; }}"),
				format!("function* gen2765_{i}(b108) {{ yield b108 ?? {a}; yield {b} * 1133; }}"),
				format!("class S2765_{i} {{ static #b108 = {a}; static {{ this.#b108 += {b}; }} static get() {{ return S2765_{i}.#b108; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2765_{i}({{ a108 = {a} }} = ) {{ return await a108?.(")
				} else {
					format!("function d2765_{i}({{ a108 = {a}, b108 = {b} }} = {{}}) {{ return (a108 ?? 0) + (b108 ?? 757); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2771_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2771_2771;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1523) + 1;
			let b = (next() % 1303) + 1;
			let programs = [
				format!("async function ag2771_{i}(a114) {{ return (await a114?.b114?.c114) ?? {a}; }}"),
				format!("function* gen2771_{i}(b114) {{ yield b114 ?? {a}; yield {b} * 1139; }}"),
				format!("class S2771_{i} {{ static #b114 = {a}; static {{ this.#b114 += {b}; }} static get() {{ return S2771_{i}.#b114; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2771_{i}({{ a114 = {a} }} = ) {{ return await a114?.(")
				} else {
					format!("function d2771_{i}({{ a114 = {a}, b114 = {b} }} = {{}}) {{ return (a114 ?? 0) + (b114 ?? 763); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2777_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2777_2777;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1529) + 1;
			let b = (next() % 1309) + 1;
			let programs = [
				format!("async function ag2777_{i}(a120) {{ return (await a120?.b120?.c120) ?? {a}; }}"),
				format!("function* gen2777_{i}(b120) {{ yield b120 ?? {a}; yield {b} * 1145; }}"),
				format!("class S2777_{i} {{ static #b120 = {a}; static {{ this.#b120 += {b}; }} static get() {{ return S2777_{i}.#b120; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2777_{i}({{ a120 = {a} }} = ) {{ return await a120?.(")
				} else {
					format!("function d2777_{i}({{ a120 = {a}, b120 = {b} }} = {{}}) {{ return (a120 ?? 0) + (b120 ?? 769); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2783_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2783_2783;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1535) + 1;
			let b = (next() % 1315) + 1;
			let programs = [
				format!("async function ag2783_{i}(a126) {{ return (await a126?.b126?.c126) ?? {a}; }}"),
				format!("function* gen2783_{i}(b126) {{ yield b126 ?? {a}; yield {b} * 1151; }}"),
				format!("class S2783_{i} {{ static #b126 = {a}; static {{ this.#b126 += {b}; }} static get() {{ return S2783_{i}.#b126; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2783_{i}({{ a126 = {a} }} = ) {{ return await a126?.(")
				} else {
					format!("function d2783_{i}({{ a126 = {a}, b126 = {b} }} = {{}}) {{ return (a126 ?? 0) + (b126 ?? 775); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2789_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2789_2789;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1541) + 1;
			let b = (next() % 1321) + 1;
			let programs = [
				format!("async function ag2789_{i}(a132) {{ return (await a132?.b132?.c132) ?? {a}; }}"),
				format!("function* gen2789_{i}(b132) {{ yield b132 ?? {a}; yield {b} * 1157; }}"),
				format!("class S2789_{i} {{ static #b132 = {a}; static {{ this.#b132 += {b}; }} static get() {{ return S2789_{i}.#b132; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2789_{i}({{ a132 = {a} }} = ) {{ return await a132?.(")
				} else {
					format!("function d2789_{i}({{ a132 = {a}, b132 = {b} }} = {{}}) {{ return (a132 ?? 0) + (b132 ?? 781); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2795_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2795_2795;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1547) + 1;
			let b = (next() % 1327) + 1;
			let programs = [
				format!("async function ag2795_{i}(a138) {{ return (await a138?.b138?.c138) ?? {a}; }}"),
				format!("function* gen2795_{i}(b138) {{ yield b138 ?? {a}; yield {b} * 1163; }}"),
				format!("class S2795_{i} {{ static #b138 = {a}; static {{ this.#b138 += {b}; }} static get() {{ return S2795_{i}.#b138; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2795_{i}({{ a138 = {a} }} = ) {{ return await a138?.(")
				} else {
					format!("function d2795_{i}({{ a138 = {a}, b138 = {b} }} = {{}}) {{ return (a138 ?? 0) + (b138 ?? 787); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2801_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2801_2801;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1553) + 1;
			let b = (next() % 1333) + 1;
			let programs = [
				format!("async function ag2801_{i}(a144) {{ return (await a144?.b144?.c144) ?? {a}; }}"),
				format!("function* gen2801_{i}(b144) {{ yield b144 ?? {a}; yield {b} * 1169; }}"),
				format!("class S2801_{i} {{ static #b144 = {a}; static {{ this.#b144 += {b}; }} static get() {{ return S2801_{i}.#b144; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2801_{i}({{ a144 = {a} }} = ) {{ return await a144?.(")
				} else {
					format!("function d2801_{i}({{ a144 = {a}, b144 = {b} }} = {{}}) {{ return (a144 ?? 0) + (b144 ?? 793); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2807_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2807_2807;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1559) + 1;
			let b = (next() % 1339) + 1;
			let programs = [
				format!("async function ag2807_{i}(a150) {{ return (await a150?.b150?.c150) ?? {a}; }}"),
				format!("function* gen2807_{i}(b150) {{ yield b150 ?? {a}; yield {b} * 1175; }}"),
				format!("class S2807_{i} {{ static #b150 = {a}; static {{ this.#b150 += {b}; }} static get() {{ return S2807_{i}.#b150; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2807_{i}({{ a150 = {a} }} = ) {{ return await a150?.(")
				} else {
					format!("function d2807_{i}({{ a150 = {a}, b150 = {b} }} = {{}}) {{ return (a150 ?? 0) + (b150 ?? 799); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2813_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2813_2813;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1565) + 1;
			let b = (next() % 1345) + 1;
			let programs = [
				format!("async function ag2813_{i}(a156) {{ return (await a156?.b156?.c156) ?? {a}; }}"),
				format!("function* gen2813_{i}(b156) {{ yield b156 ?? {a}; yield {b} * 1181; }}"),
				format!("class S2813_{i} {{ static #b156 = {a}; static {{ this.#b156 += {b}; }} static get() {{ return S2813_{i}.#b156; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2813_{i}({{ a156 = {a} }} = ) {{ return await a156?.(")
				} else {
					format!("function d2813_{i}({{ a156 = {a}, b156 = {b} }} = {{}}) {{ return (a156 ?? 0) + (b156 ?? 805); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2819_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2819_2819;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1571) + 1;
			let b = (next() % 1351) + 1;
			let programs = [
				format!("async function ag2819_{i}(a162) {{ return (await a162?.b162?.c162) ?? {a}; }}"),
				format!("function* gen2819_{i}(b162) {{ yield b162 ?? {a}; yield {b} * 1187; }}"),
				format!("class S2819_{i} {{ static #b162 = {a}; static {{ this.#b162 += {b}; }} static get() {{ return S2819_{i}.#b162; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2819_{i}({{ a162 = {a} }} = ) {{ return await a162?.(")
				} else {
					format!("function d2819_{i}({{ a162 = {a}, b162 = {b} }} = {{}}) {{ return (a162 ?? 0) + (b162 ?? 811); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2825_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2825_2825;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1577) + 1;
			let b = (next() % 1357) + 1;
			let programs = [
				format!("async function ag2825_{i}(a168) {{ return (await a168?.b168?.c168) ?? {a}; }}"),
				format!("function* gen2825_{i}(b168) {{ yield b168 ?? {a}; yield {b} * 1193; }}"),
				format!("class S2825_{i} {{ static #b168 = {a}; static {{ this.#b168 += {b}; }} static get() {{ return S2825_{i}.#b168; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2825_{i}({{ a168 = {a} }} = ) {{ return await a168?.(")
				} else {
					format!("function d2825_{i}({{ a168 = {a}, b168 = {b} }} = {{}}) {{ return (a168 ?? 0) + (b168 ?? 817); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2831_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2831_2831;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1583) + 1;
			let b = (next() % 1363) + 1;
			let programs = [
				format!("async function ag2831_{i}(a174) {{ return (await a174?.b174?.c174) ?? {a}; }}"),
				format!("function* gen2831_{i}(b174) {{ yield b174 ?? {a}; yield {b} * 1199; }}"),
				format!("class S2831_{i} {{ static #b174 = {a}; static {{ this.#b174 += {b}; }} static get() {{ return S2831_{i}.#b174; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2831_{i}({{ a174 = {a} }} = ) {{ return await a174?.(")
				} else {
					format!("function d2831_{i}({{ a174 = {a}, b174 = {b} }} = {{}}) {{ return (a174 ?? 0) + (b174 ?? 823); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2837_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2837_2837;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1589) + 1;
			let b = (next() % 1369) + 1;
			let programs = [
				format!("async function ag2837_{i}(a180) {{ return (await a180?.b180?.c180) ?? {a}; }}"),
				format!("function* gen2837_{i}(b180) {{ yield b180 ?? {a}; yield {b} * 1205; }}"),
				format!("class S2837_{i} {{ static #b180 = {a}; static {{ this.#b180 += {b}; }} static get() {{ return S2837_{i}.#b180; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2837_{i}({{ a180 = {a} }} = ) {{ return await a180?.(")
				} else {
					format!("function d2837_{i}({{ a180 = {a}, b180 = {b} }} = {{}}) {{ return (a180 ?? 0) + (b180 ?? 829); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2843_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2843_2843;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1595) + 1;
			let b = (next() % 1375) + 1;
			let programs = [
				format!("async function ag2843_{i}(a186) {{ return (await a186?.b186?.c186) ?? {a}; }}"),
				format!("function* gen2843_{i}(b186) {{ yield b186 ?? {a}; yield {b} * 1211; }}"),
				format!("class S2843_{i} {{ static #b186 = {a}; static {{ this.#b186 += {b}; }} static get() {{ return S2843_{i}.#b186; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2843_{i}({{ a186 = {a} }} = ) {{ return await a186?.(")
				} else {
					format!("function d2843_{i}({{ a186 = {a}, b186 = {b} }} = {{}}) {{ return (a186 ?? 0) + (b186 ?? 835); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2849_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2849_2849;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1601) + 1;
			let b = (next() % 1381) + 1;
			let programs = [
				format!("async function ag2849_{i}(a192) {{ return (await a192?.b192?.c192) ?? {a}; }}"),
				format!("function* gen2849_{i}(b192) {{ yield b192 ?? {a}; yield {b} * 1217; }}"),
				format!("class S2849_{i} {{ static #b192 = {a}; static {{ this.#b192 += {b}; }} static get() {{ return S2849_{i}.#b192; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2849_{i}({{ a192 = {a} }} = ) {{ return await a192?.(")
				} else {
					format!("function d2849_{i}({{ a192 = {a}, b192 = {b} }} = {{}}) {{ return (a192 ?? 0) + (b192 ?? 841); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2855_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2855_2855;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1607) + 1;
			let b = (next() % 1387) + 1;
			let programs = [
				format!("async function ag2855_{i}(a198) {{ return (await a198?.b198?.c198) ?? {a}; }}"),
				format!("function* gen2855_{i}(b198) {{ yield b198 ?? {a}; yield {b} * 1223; }}"),
				format!("class S2855_{i} {{ static #b198 = {a}; static {{ this.#b198 += {b}; }} static get() {{ return S2855_{i}.#b198; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2855_{i}({{ a198 = {a} }} = ) {{ return await a198?.(")
				} else {
					format!("function d2855_{i}({{ a198 = {a}, b198 = {b} }} = {{}}) {{ return (a198 ?? 0) + (b198 ?? 847); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2861_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2861_2861;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1613) + 1;
			let b = (next() % 1391) + 1;
			let programs = [
				format!("async function ag2861_{i}(a199) {{ return (await a199?.b199?.c199) ?? {a}; }}"),
				format!("function* gen2861_{i}(b199) {{ yield b199 ?? {a}; yield {b} * 1229; }}"),
				format!("class S2861_{i} {{ static #b199 = {a}; static {{ this.#b199 += {b}; }} static get() {{ return S2861_{i}.#b199; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2861_{i}({{ a199 = {a} }} = ) {{ return await a199?.(")
				} else {
					format!("function d2861_{i}({{ a199 = {a}, b199 = {b} }} = {{}}) {{ return (a199 ?? 0) + (b199 ?? 851); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2867_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2867_2867;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1619) + 1;
			let b = (next() % 1395) + 1;
			let programs = [
				format!("async function ag2867_{i}(a200) {{ return (await a200?.b200?.c200) ?? {a}; }}"),
				format!("function* gen2867_{i}(b200) {{ yield b200 ?? {a}; yield {b} * 1231; }}"),
				format!("class S2867_{i} {{ static #b200 = {a}; static {{ this.#b200 += {b}; }} static get() {{ return S2867_{i}.#b200; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2867_{i}({{ a200 = {a} }} = ) {{ return await a200?.(")
				} else {
					format!("function d2867_{i}({{ a200 = {a}, b200 = {b} }} = {{}}) {{ return (a200 ?? 0) + (b200 ?? 855); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2873_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2873_2873;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1621) + 1;
			let b = (next() % 1399) + 1;
			let programs = [
				format!("async function ag2873_{i}(a201) {{ return (await a201?.b201?.c201) ?? {a}; }}"),
				format!("function* gen2873_{i}(b201) {{ yield b201 ?? {a}; yield {b} * 1237; }}"),
				format!("class S2873_{i} {{ static #b201 = {a}; static {{ this.#b201 += {b}; }} static get() {{ return S2873_{i}.#b201; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2873_{i}({{ a201 = {a} }} = ) {{ return await a201?.(")
				} else {
					format!("function d2873_{i}({{ a201 = {a}, b201 = {b} }} = {{}}) {{ return (a201 ?? 0) + (b201 ?? 859); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2879_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2879_2879;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1627) + 1;
			let b = (next() % 1403) + 1;
			let programs = [
				format!("async function ag2879_{i}(a202) {{ return (await a202?.b202?.c202) ?? {a}; }}"),
				format!("function* gen2879_{i}(b202) {{ yield b202 ?? {a}; yield {b} * 1249; }}"),
				format!("class S2879_{i} {{ static #b202 = {a}; static {{ this.#b202 += {b}; }} static get() {{ return S2879_{i}.#b202; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2879_{i}({{ a202 = {a} }} = ) {{ return await a202?.(")
				} else {
					format!("function d2879_{i}({{ a202 = {a}, b202 = {b} }} = {{}}) {{ return (a202 ?? 0) + (b202 ?? 863); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2885_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2885_2885;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1637) + 1;
			let b = (next() % 1409) + 1;
			let programs = [
				format!("async function ag2885_{i}(a203) {{ return (await a203?.b203?.c203) ?? {a}; }}"),
				format!("function* gen2885_{i}(b203) {{ yield b203 ?? {a}; yield {b} * 1259; }}"),
				format!("class S2885_{i} {{ static #b203 = {a}; static {{ this.#b203 += {b}; }} static get() {{ return S2885_{i}.#b203; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2885_{i}({{ a203 = {a} }} = ) {{ return await a203?.(")
				} else {
					format!("function d2885_{i}({{ a203 = {a}, b203 = {b} }} = {{}}) {{ return (a203 ?? 0) + (b203 ?? 867); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2891_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2891_2891;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1657) + 1;
			let b = (next() % 1413) + 1;
			let programs = [
				format!("async function ag2891_{i}(a204) {{ return (await a204?.b204?.c204) ?? {a}; }}"),
				format!("function* gen2891_{i}(b204) {{ yield b204 ?? {a}; yield {b} * 1277; }}"),
				format!("class S2891_{i} {{ static #b204 = {a}; static {{ this.#b204 += {b}; }} static get() {{ return S2891_{i}.#b204; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2891_{i}({{ a204 = {a} }} = ) {{ return await a204?.(")
				} else {
					format!("function d2891_{i}({{ a204 = {a}, b204 = {b} }} = {{}}) {{ return (a204 ?? 0) + (b204 ?? 871); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2897_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2897_2897;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1663) + 1;
			let b = (next() % 1423) + 1;
			let programs = [
				format!("async function ag2897_{i}(a205) {{ return (await a205?.b205?.c205) ?? {a}; }}"),
				format!("function* gen2897_{i}(b205) {{ yield b205 ?? {a}; yield {b} * 1279; }}"),
				format!("class S2897_{i} {{ static #b205 = {a}; static {{ this.#b205 += {b}; }} static get() {{ return S2897_{i}.#b205; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2897_{i}({{ a205 = {a} }} = ) {{ return await a205?.(")
				} else {
					format!("function d2897_{i}({{ a205 = {a}, b205 = {b} }} = {{}}) {{ return (a205 ?? 0) + (b205 ?? 877); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2903_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2903_2903;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1667) + 1;
			let b = (next() % 1427) + 1;
			let programs = [
				format!("async function ag2903_{i}(a206) {{ return (await a206?.b206?.c206) ?? {a}; }}"),
				format!("function* gen2903_{i}(b206) {{ yield b206 ?? {a}; yield {b} * 1283; }}"),
				format!("class S2903_{i} {{ static #b206 = {a}; static {{ this.#b206 += {b}; }} static get() {{ return S2903_{i}.#b206; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2903_{i}({{ a206 = {a} }} = ) {{ return await a206?.(")
				} else {
					format!("function d2903_{i}({{ a206 = {a}, b206 = {b} }} = {{}}) {{ return (a206 ?? 0) + (b206 ?? 881); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2909_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2909_2909;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1669) + 1;
			let b = (next() % 1429) + 1;
			let programs = [
				format!("async function ag2909_{i}(a207) {{ return (await a207?.b207?.c207) ?? {a}; }}"),
				format!("function* gen2909_{i}(b207) {{ yield b207 ?? {a}; yield {b} * 1289; }}"),
				format!("class S2909_{i} {{ static #b207 = {a}; static {{ this.#b207 += {b}; }} static get() {{ return S2909_{i}.#b207; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2909_{i}({{ a207 = {a} }} = ) {{ return await a207?.(")
				} else {
					format!("function d2909_{i}({{ a207 = {a}, b207 = {b} }} = {{}}) {{ return (a207 ?? 0) + (b207 ?? 883); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2915_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2915_2915;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1693) + 1;
			let b = (next() % 1433) + 1;
			let programs = [
				format!("async function ag2915_{i}(a208) {{ return (await a208?.b208?.c208) ?? {a}; }}"),
				format!("function* gen2915_{i}(b208) {{ yield b208 ?? {a}; yield {b} * 1291; }}"),
				format!("class S2915_{i} {{ static #b208 = {a}; static {{ this.#b208 += {b}; }} static get() {{ return S2915_{i}.#b208; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2915_{i}({{ a208 = {a} }} = ) {{ return await a208?.(")
				} else {
					format!("function d2915_{i}({{ a208 = {a}, b208 = {b} }} = {{}}) {{ return (a208 ?? 0) + (b208 ?? 887); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2921_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2921_2921;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1697) + 1;
			let b = (next() % 1439) + 1;
			let programs = [
				format!("async function ag2921_{i}(a209) {{ return (await a209?.b209?.c209) ?? {a}; }}"),
				format!("function* gen2921_{i}(b209) {{ yield b209 ?? {a}; yield {b} * 1297; }}"),
				format!("class S2921_{i} {{ static #b209 = {a}; static {{ this.#b209 += {b}; }} static get() {{ return S2921_{i}.#b209; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2921_{i}({{ a209 = {a} }} = ) {{ return await a209?.(")
				} else {
					format!("function d2921_{i}({{ a209 = {a}, b209 = {b} }} = {{}}) {{ return (a209 ?? 0) + (b209 ?? 889); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2927_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2927_2927;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1699) + 1;
			let b = (next() % 1447) + 1;
			let programs = [
				format!("async function ag2927_{i}(a210) {{ return (await a210?.b210?.c210) ?? {a}; }}"),
				format!("function* gen2927_{i}(b210) {{ yield b210 ?? {a}; yield {b} * 1301; }}"),
				format!("class S2927_{i} {{ static #b210 = {a}; static {{ this.#b210 += {b}; }} static get() {{ return S2927_{i}.#b210; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2927_{i}({{ a210 = {a} }} = ) {{ return await a210?.(")
				} else {
					format!("function d2927_{i}({{ a210 = {a}, b210 = {b} }} = {{}}) {{ return (a210 ?? 0) + (b210 ?? 891); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2933_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2933_2933;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1709) + 1;
			let b = (next() % 1451) + 1;
			let programs = [
				format!("async function ag2933_{i}(a211) {{ return (await a211?.b211?.c211) ?? {a}; }}"),
				format!("function* gen2933_{i}(b211) {{ yield b211 ?? {a}; yield {b} * 1303; }}"),
				format!("class S2933_{i} {{ static #b211 = {a}; static {{ this.#b211 += {b}; }} static get() {{ return S2933_{i}.#b211; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2933_{i}({{ a211 = {a} }} = ) {{ return await a211?.(")
				} else {
					format!("function d2933_{i}({{ a211 = {a}, b211 = {b} }} = {{}}) {{ return (a211 ?? 0) + (b211 ?? 893); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2939_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2939_2939;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1721) + 1;
			let b = (next() % 1453) + 1;
			let programs = [
				format!("async function ag2939_{i}(a212) {{ return (await a212?.b212?.c212) ?? {a}; }}"),
				format!("function* gen2939_{i}(b212) {{ yield b212 ?? {a}; yield {b} * 1307; }}"),
				format!("class S2939_{i} {{ static #b212 = {a}; static {{ this.#b212 += {b}; }} static get() {{ return S2939_{i}.#b212; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2939_{i}({{ a212 = {a} }} = ) {{ return await a212?.(")
				} else {
					format!("function d2939_{i}({{ a212 = {a}, b212 = {b} }} = {{}}) {{ return (a212 ?? 0) + (b212 ?? 899); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2945_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2945_2945;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1723) + 1;
			let b = (next() % 1457) + 1;
			let programs = [
				format!("async function ag2945_{i}(a213) {{ return (await a213?.b213?.c213) ?? {a}; }}"),
				format!("function* gen2945_{i}(b213) {{ yield b213 ?? {a}; yield {b} * 1319; }}"),
				format!("class S2945_{i} {{ static #b213 = {a}; static {{ this.#b213 += {b}; }} static get() {{ return S2945_{i}.#b213; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2945_{i}({{ a213 = {a} }} = ) {{ return await a213?.(")
				} else {
					format!("function d2945_{i}({{ a213 = {a}, b213 = {b} }} = {{}}) {{ return (a213 ?? 0) + (b213 ?? 901); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2951_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2951_2951;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1733) + 1;
			let b = (next() % 1459) + 1;
			let programs = [
				format!("async function ag2951_{i}(a214) {{ return (await a214?.b214?.c214) ?? {a}; }}"),
				format!("function* gen2951_{i}(b214) {{ yield b214 ?? {a}; yield {b} * 1321; }}"),
				format!("class S2951_{i} {{ static #b214 = {a}; static {{ this.#b214 += {b}; }} static get() {{ return S2951_{i}.#b214; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2951_{i}({{ a214 = {a} }} = ) {{ return await a214?.(")
				} else {
					format!("function d2951_{i}({{ a214 = {a}, b214 = {b} }} = {{}}) {{ return (a214 ?? 0) + (b214 ?? 907); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2957_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2957_2957;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1741) + 1;
			let b = (next() % 1463) + 1;
			let programs = [
				format!("async function ag2957_{i}(a215) {{ return (await a215?.b215?.c215) ?? {a}; }}"),
				format!("function* gen2957_{i}(b215) {{ yield b215 ?? {a}; yield {b} * 1327; }}"),
				format!("class S2957_{i} {{ static #b215 = {a}; static {{ this.#b215 += {b}; }} static get() {{ return S2957_{i}.#b215; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2957_{i}({{ a215 = {a} }} = ) {{ return await a215?.(")
				} else {
					format!("function d2957_{i}({{ a215 = {a}, b215 = {b} }} = {{}}) {{ return (a215 ?? 0) + (b215 ?? 911); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2963_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2963_2963;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1747) + 1;
			let b = (next() % 1471) + 1;
			let programs = [
				format!("async function ag2963_{i}(a216) {{ return (await a216?.b216?.c216) ?? {a}; }}"),
				format!("function* gen2963_{i}(b216) {{ yield b216 ?? {a}; yield {b} * 1361; }}"),
				format!("class S2963_{i} {{ static #b216 = {a}; static {{ this.#b216 += {b}; }} static get() {{ return S2963_{i}.#b216; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2963_{i}({{ a216 = {a} }} = ) {{ return await a216?.(")
				} else {
					format!("function d2963_{i}({{ a216 = {a}, b216 = {b} }} = {{}}) {{ return (a216 ?? 0) + (b216 ?? 919); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2969_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2969_2969;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1753) + 1;
			let b = (next() % 1481) + 1;
			let programs = [
				format!("async function ag2969_{i}(a217) {{ return (await a217?.b217?.c217) ?? {a}; }}"),
				format!("function* gen2969_{i}(b217) {{ yield b217 ?? {a}; yield {b} * 1367; }}"),
				format!("class S2969_{i} {{ static #b217 = {a}; static {{ this.#b217 += {b}; }} static get() {{ return S2969_{i}.#b217; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2969_{i}({{ a217 = {a} }} = ) {{ return await a217?.(")
				} else {
					format!("function d2969_{i}({{ a217 = {a}, b217 = {b} }} = {{}}) {{ return (a217 ?? 0) + (b217 ?? 929); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2975_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2975_2975;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1759) + 1;
			let b = (next() % 1483) + 1;
			let programs = [
				format!("async function ag2975_{i}(a218) {{ return (await a218?.b218?.c218) ?? {a}; }}"),
				format!("function* gen2975_{i}(b218) {{ yield b218 ?? {a}; yield {b} * 1373; }}"),
				format!("class S2975_{i} {{ static #b218 = {a}; static {{ this.#b218 += {b}; }} static get() {{ return S2975_{i}.#b218; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2975_{i}({{ a218 = {a} }} = ) {{ return await a218?.(")
				} else {
					format!("function d2975_{i}({{ a218 = {a}, b218 = {b} }} = {{}}) {{ return (a218 ?? 0) + (b218 ?? 937); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2981_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2981_2981;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1777) + 1;
			let b = (next() % 1487) + 1;
			let programs = [
				format!("async function ag2981_{i}(a219) {{ return (await a219?.b219?.c219) ?? {a}; }}"),
				format!("function* gen2981_{i}(b219) {{ yield b219 ?? {a}; yield {b} * 1381; }}"),
				format!("class S2981_{i} {{ static #b219 = {a}; static {{ this.#b219 += {b}; }} static get() {{ return S2981_{i}.#b219; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2981_{i}({{ a219 = {a} }} = ) {{ return await a219?.(")
				} else {
					format!("function d2981_{i}({{ a219 = {a}, b219 = {b} }} = {{}}) {{ return (a219 ?? 0) + (b219 ?? 941); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2987_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2987_2987;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1783) + 1;
			let b = (next() % 1489) + 1;
			let programs = [
				format!("async function ag2987_{i}(a220) {{ return (await a220?.b220?.c220) ?? {a}; }}"),
				format!("function* gen2987_{i}(b220) {{ yield b220 ?? {a}; yield {b} * 1399; }}"),
				format!("class S2987_{i} {{ static #b220 = {a}; static {{ this.#b220 += {b}; }} static get() {{ return S2987_{i}.#b220; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2987_{i}({{ a220 = {a} }} = ) {{ return await a220?.(")
				} else {
					format!("function d2987_{i}({{ a220 = {a}, b220 = {b} }} = {{}}) {{ return (a220 ?? 0) + (b220 ?? 947); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2993_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2993_2993;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1787) + 1;
			let b = (next() % 1493) + 1;
			let programs = [
				format!("async function ag2993_{i}(a221) {{ return (await a221?.b221?.c221) ?? {a}; }}"),
				format!("function* gen2993_{i}(b221) {{ yield b221 ?? {a}; yield {b} * 1409; }}"),
				format!("class S2993_{i} {{ static #b221 = {a}; static {{ this.#b221 += {b}; }} static get() {{ return S2993_{i}.#b221; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2993_{i}({{ a221 = {a} }} = ) {{ return await a221?.(")
				} else {
					format!("function d2993_{i}({{ a221 = {a}, b221 = {b} }} = {{}}) {{ return (a221 ?? 0) + (b221 ?? 953); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave2999_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x2999_2999;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1789) + 1;
			let b = (next() % 1499) + 1;
			let programs = [
				format!("async function ag2999_{i}(a222) {{ return (await a222?.b222?.c222) ?? {a}; }}"),
				format!("function* gen2999_{i}(b222) {{ yield b222 ?? {a}; yield {b} * 1423; }}"),
				format!("class S2999_{i} {{ static #b222 = {a}; static {{ this.#b222 += {b}; }} static get() {{ return S2999_{i}.#b222; }} }}"),
				if i % 4 == 0 {
					format!("async function bad2999_{i}({{ a222 = {a} }} = ) {{ return await a222?.(")
				} else {
					format!("function d2999_{i}({{ a222 = {a}, b222 = {b} }} = {{}}) {{ return (a222 ?? 0) + (b222 ?? 967); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3005_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3005_3005;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1801) + 1;
			let b = (next() % 1511) + 1;
			let programs = [
				format!("async function ag3005_{i}(a223) {{ return (await a223?.b223?.c223) ?? {a}; }}"),
				format!("function* gen3005_{i}(b223) {{ yield b223 ?? {a}; yield {b} * 1427; }}"),
				format!("class S3005_{i} {{ static #b223 = {a}; static {{ this.#b223 += {b}; }} static get() {{ return S3005_{i}.#b223; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3005_{i}({{ a223 = {a} }} = ) {{ return await a223?.(")
				} else {
					format!("function d3005_{i}({{ a223 = {a}, b223 = {b} }} = {{}}) {{ return (a223 ?? 0) + (b223 ?? 971); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3011_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3011_3011;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1811) + 1;
			let b = (next() % 1523) + 1;
			let programs = [
				format!("async function ag3011_{i}(a224) {{ return (await a224?.b224?.c224) ?? {a}; }}"),
				format!("function* gen3011_{i}(b224) {{ yield b224 ?? {a}; yield {b} * 1429; }}"),
				format!("class S3011_{i} {{ static #b224 = {a}; static {{ this.#b224 += {b}; }} static get() {{ return S3011_{i}.#b224; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3011_{i}({{ a224 = {a} }} = ) {{ return await a224?.(")
				} else {
					format!("function d3011_{i}({{ a224 = {a}, b224 = {b} }} = {{}}) {{ return (a224 ?? 0) + (b224 ?? 977); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3017_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3017_3017;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1823) + 1;
			let b = (next() % 1531) + 1;
			let programs = [
				format!("async function ag3017_{i}(a225) {{ return (await a225?.b225?.c225) ?? {a}; }}"),
				format!("function* gen3017_{i}(b225) {{ yield b225 ?? {a}; yield {b} * 1433; }}"),
				format!("class S3017_{i} {{ static #b225 = {a}; static {{ this.#b225 += {b}; }} static get() {{ return S3017_{i}.#b225; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3017_{i}({{ a225 = {a} }} = ) {{ return await a225?.(")
				} else {
					format!("function d3017_{i}({{ a225 = {a}, b225 = {b} }} = {{}}) {{ return (a225 ?? 0) + (b225 ?? 983); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3023_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3023_3023;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1831) + 1;
			let b = (next() % 1543) + 1;
			let programs = [
				format!("async function ag3023_{i}(a226) {{ return (await a226?.b226?.c226) ?? {a}; }}"),
				format!("function* gen3023_{i}(b226) {{ yield b226 ?? {a}; yield {b} * 1439; }}"),
				format!("class S3023_{i} {{ static #b226 = {a}; static {{ this.#b226 += {b}; }} static get() {{ return S3023_{i}.#b226; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3023_{i}({{ a226 = {a} }} = ) {{ return await a226?.(")
				} else {
					format!("function d3023_{i}({{ a226 = {a}, b226 = {b} }} = {{}}) {{ return (a226 ?? 0) + (b226 ?? 991); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3029_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3029_3029;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1847) + 1;
			let b = (next() % 1549) + 1;
			let programs = [
				format!("async function ag3029_{i}(a227) {{ return (await a227?.b227?.c227) ?? {a}; }}"),
				format!("function* gen3029_{i}(b227) {{ yield b227 ?? {a}; yield {b} * 1447; }}"),
				format!("class S3029_{i} {{ static #b227 = {a}; static {{ this.#b227 += {b}; }} static get() {{ return S3029_{i}.#b227; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3029_{i}({{ a227 = {a} }} = ) {{ return await a227?.(")
				} else {
					format!("function d3029_{i}({{ a227 = {a}, b227 = {b} }} = {{}}) {{ return (a227 ?? 0) + (b227 ?? 997); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3035_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3035_3035;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1861) + 1;
			let b = (next() % 1553) + 1;
			let programs = [
				format!("async function ag3035_{i}(a228) {{ return (await a228?.b228?.c228) ?? {a}; }}"),
				format!("function* gen3035_{i}(b228) {{ yield b228 ?? {a}; yield {b} * 1451; }}"),
				format!("class S3035_{i} {{ static #b228 = {a}; static {{ this.#b228 += {b}; }} static get() {{ return S3035_{i}.#b228; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3035_{i}({{ a228 = {a} }} = ) {{ return await a228?.(")
				} else {
					format!("function d3035_{i}({{ a228 = {a}, b228 = {b} }} = {{}}) {{ return (a228 ?? 0) + (b228 ?? 1009); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3041_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3041_3041;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1867) + 1;
			let b = (next() % 1559) + 1;
			let programs = [
				format!("async function ag3041_{i}(a229) {{ return (await a229?.b229?.c229) ?? {a}; }}"),
				format!("function* gen3041_{i}(b229) {{ yield b229 ?? {a}; yield {b} * 1453; }}"),
				format!("class S3041_{i} {{ static #b229 = {a}; static {{ this.#b229 += {b}; }} static get() {{ return S3041_{i}.#b229; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3041_{i}({{ a229 = {a} }} = ) {{ return await a229?.(")
				} else {
					format!("function d3041_{i}({{ a229 = {a}, b229 = {b} }} = {{}}) {{ return (a229 ?? 0) + (b229 ?? 1013); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3047_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3047_3047;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1871) + 1;
			let b = (next() % 1567) + 1;
			let programs = [
				format!("async function ag3047_{i}(a230) {{ return (await a230?.b230?.c230) ?? {a}; }}"),
				format!("function* gen3047_{i}(b230) {{ yield b230 ?? {a}; yield {b} * 1459; }}"),
				format!("class S3047_{i} {{ static #b230 = {a}; static {{ this.#b230 += {b}; }} static get() {{ return S3047_{i}.#b230; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3047_{i}({{ a230 = {a} }} = ) {{ return await a230?.(")
				} else {
					format!("function d3047_{i}({{ a230 = {a}, b230 = {b} }} = {{}}) {{ return (a230 ?? 0) + (b230 ?? 1019); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3053_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3053_3053;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1873) + 1;
			let b = (next() % 1571) + 1;
			let programs = [
				format!("async function ag3053_{i}(b231) {{ return (await b231?.c231?.d231) ?? {a}; }}"),
				format!("function* gen3053_{i}(c231) {{ yield c231 ?? {a}; yield {b} * 1471; }}"),
				format!("class S3053_{i} {{ static #c231 = {a}; static {{ this.#c231 += {b}; }} static get() {{ return S3053_{i}.#c231; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3053_{i}({{ b231 = {a} }} = ) {{ return await b231?.(")
				} else {
					format!("function d3053_{i}({{ b231 = {a}, c231 = {b} }} = {{}}) {{ return (b231 ?? 0) + (c231 ?? 1021); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3059_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3059_3059;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1877) + 1;
			let b = (next() % 1579) + 1;
			let programs = [
				format!("async function ag3059_{i}(c232) {{ return (await c232?.d232?.e232) ?? {a}; }}"),
				format!("function* gen3059_{i}(d232) {{ yield d232 ?? {a}; yield {b} * 1481; }}"),
				format!("class S3059_{i} {{ static #d232 = {a}; static {{ this.#d232 += {b}; }} static get() {{ return S3059_{i}.#d232; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3059_{i}({{ c232 = {a} }} = ) {{ return await c232?.(")
				} else {
					format!("function d3059_{i}({{ c232 = {a}, d232 = {b} }} = {{}}) {{ return (c232 ?? 0) + (d232 ?? 1031); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3065_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3065_3065;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1879) + 1;
			let b = (next() % 1583) + 1;
			let programs = [
				format!("async function ag3065_{i}(d233) {{ return (await d233?.e233?.f233) ?? {a}; }}"),
				format!("function* gen3065_{i}(e233) {{ yield e233 ?? {a}; yield {b} * 1483; }}"),
				format!("class S3065_{i} {{ static #e233 = {a}; static {{ this.#e233 += {b}; }} static get() {{ return S3065_{i}.#e233; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3065_{i}({{ d233 = {a} }} = ) {{ return await d233?.(")
				} else {
					format!("function d3065_{i}({{ d233 = {a}, e233 = {b} }} = {{}}) {{ return (d233 ?? 0) + (e233 ?? 1033); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3071_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3071_3071;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1889) + 1;
			let b = (next() % 1597) + 1;
			let programs = [
				format!("async function ag3071_{i}(e234) {{ return (await e234?.f234?.g234) ?? {a}; }}"),
				format!("function* gen3071_{i}(f234) {{ yield f234 ?? {a}; yield {b} * 1487; }}"),
				format!("class S3071_{i} {{ static #f234 = {a}; static {{ this.#f234 += {b}; }} static get() {{ return S3071_{i}.#f234; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3071_{i}({{ e234 = {a} }} = ) {{ return await e234?.(")
				} else {
					format!("function d3071_{i}({{ e234 = {a}, f234 = {b} }} = {{}}) {{ return (e234 ?? 0) + (f234 ?? 1039); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3077_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3077_3077;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1901) + 1;
			let b = (next() % 1601) + 1;
			let programs = [
				format!("async function ag3077_{i}(f235) {{ return (await f235?.g235?.h235) ?? {a}; }}"),
				format!("function* gen3077_{i}(g235) {{ yield g235 ?? {a}; yield {b} * 1489; }}"),
				format!("class S3077_{i} {{ static #g235 = {a}; static {{ this.#g235 += {b}; }} static get() {{ return S3077_{i}.#g235; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3077_{i}({{ f235 = {a} }} = ) {{ return await f235?.(")
				} else {
					format!("function d3077_{i}({{ f235 = {a}, g235 = {b} }} = {{}}) {{ return (f235 ?? 0) + (g235 ?? 1049); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3083_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3083_3083;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1907) + 1;
			let b = (next() % 1607) + 1;
			let programs = [
				format!("async function ag3083_{i}(g236) {{ return (await g236?.h236?.j236) ?? {a}; }}"),
				format!("function* gen3083_{i}(h236) {{ yield h236 ?? {a}; yield {b} * 1493; }}"),
				format!("class S3083_{i} {{ static #h236 = {a}; static {{ this.#h236 += {b}; }} static get() {{ return S3083_{i}.#h236; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3083_{i}({{ g236 = {a} }} = ) {{ return await g236?.(")
				} else {
					format!("function d3083_{i}({{ g236 = {a}, h236 = {b} }} = {{}}) {{ return (g236 ?? 0) + (h236 ?? 1051); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3089_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3089_3089;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1913) + 1;
			let b = (next() % 1609) + 1;
			let programs = [
				format!("async function ag3089_{i}(h237) {{ return (await h237?.j237?.k237) ?? {a}; }}"),
				format!("function* gen3089_{i}(j237) {{ yield j237 ?? {a}; yield {b} * 1499; }}"),
				format!("class S3089_{i} {{ static #j237 = {a}; static {{ this.#j237 += {b}; }} static get() {{ return S3089_{i}.#j237; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3089_{i}({{ h237 = {a} }} = ) {{ return await h237?.(")
				} else {
					format!("function d3089_{i}({{ h237 = {a}, j237 = {b} }} = {{}}) {{ return (h237 ?? 0) + (j237 ?? 1061); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3095_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3095_3095;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1931) + 1;
			let b = (next() % 1613) + 1;
			let programs = [
				format!("async function ag3095_{i}(j238) {{ return (await j238?.k238?.m238) ?? {a}; }}"),
				format!("function* gen3095_{i}(k238) {{ yield k238 ?? {a}; yield {b} * 1511; }}"),
				format!("class S3095_{i} {{ static #k238 = {a}; static {{ this.#k238 += {b}; }} static get() {{ return S3095_{i}.#k238; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3095_{i}({{ j238 = {a} }} = ) {{ return await j238?.(")
				} else {
					format!("function d3095_{i}({{ j238 = {a}, k238 = {b} }} = {{}}) {{ return (j238 ?? 0) + (k238 ?? 1063); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3101_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3101_3101;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1933) + 1;
			let b = (next() % 1619) + 1;
			let programs = [
				format!("async function ag3101_{i}(k239) {{ return (await k239?.m239?.n239) ?? {a}; }}"),
				format!("function* gen3101_{i}(m239) {{ yield m239 ?? {a}; yield {b} * 1523; }}"),
				format!("class S3101_{i} {{ static #m239 = {a}; static {{ this.#m239 += {b}; }} static get() {{ return S3101_{i}.#m239; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3101_{i}({{ k239 = {a} }} = ) {{ return await k239?.(")
				} else {
					format!("function d3101_{i}({{ k239 = {a}, m239 = {b} }} = {{}}) {{ return (k239 ?? 0) + (m239 ?? 1069); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3107_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3107_3107;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1949) + 1;
			let b = (next() % 1621) + 1;
			let programs = [
				format!("async function ag3107_{i}(m240) {{ return (await m240?.n240?.p240) ?? {a}; }}"),
				format!("function* gen3107_{i}(n240) {{ yield n240 ?? {a}; yield {b} * 1531; }}"),
				format!("class S3107_{i} {{ static #n240 = {a}; static {{ this.#n240 += {b}; }} static get() {{ return S3107_{i}.#n240; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3107_{i}({{ m240 = {a} }} = ) {{ return await m240?.(")
				} else {
					format!("function d3107_{i}({{ m240 = {a}, n240 = {b} }} = {{}}) {{ return (m240 ?? 0) + (n240 ?? 1087); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3113_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3113_3113;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1951) + 1;
			let b = (next() % 1627) + 1;
			let programs = [
				format!("async function ag3113_{i}(n241) {{ return (await n241?.p241?.q241) ?? {a}; }}"),
				format!("function* gen3113_{i}(p241) {{ yield p241 ?? {a}; yield {b} * 1543; }}"),
				format!("class S3113_{i} {{ static #p241 = {a}; static {{ this.#p241 += {b}; }} static get() {{ return S3113_{i}.#p241; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3113_{i}({{ n241 = {a} }} = ) {{ return await n241?.(")
				} else {
					format!("function d3113_{i}({{ n241 = {a}, p241 = {b} }} = {{}}) {{ return (n241 ?? 0) + (p241 ?? 1091); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3119_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3119_3119;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1973) + 1;
			let b = (next() % 1637) + 1;
			let programs = [
				format!("async function ag3119_{i}(n242) {{ return (await n242?.p242?.q242) ?? {a}; }}"),
				format!("function* gen3119_{i}(p242) {{ yield p242 ?? {a}; yield {b} * 1549; }}"),
				format!("class S3119_{i} {{ static #p242 = {a}; static {{ this.#p242 += {b}; }} static get() {{ return S3119_{i}.#p242; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3119_{i}({{ n242 = {a} }} = ) {{ return await n242?.(")
				} else {
					format!("function d3119_{i}({{ n242 = {a}, p242 = {b} }} = {{}}) {{ return (n242 ?? 0) + (p242 ?? 1093); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3125_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3125_3125;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1979) + 1;
			let b = (next() % 1657) + 1;
			let programs = [
				format!("async function ag3125_{i}(p243) {{ return (await p243?.q243?.r243) ?? {a}; }}"),
				format!("function* gen3125_{i}(q243) {{ yield q243 ?? {a}; yield {b} * 1553; }}"),
				format!("class S3125_{i} {{ static #q243 = {a}; static {{ this.#q243 += {b}; }} static get() {{ return S3125_{i}.#q243; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3125_{i}({{ p243 = {a} }} = ) {{ return await p243?.(")
				} else {
					format!("function d3125_{i}({{ p243 = {a}, q243 = {b} }} = {{}}) {{ return (p243 ?? 0) + (q243 ?? 1097); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3131_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3131_3131;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1987) + 1;
			let b = (next() % 1663) + 1;
			let programs = [
				format!("async function ag3131_{i}(q244) {{ return (await q244?.r244?.s244) ?? {a}; }}"),
				format!("function* gen3131_{i}(r244) {{ yield r244 ?? {a}; yield {b} * 1559; }}"),
				format!("class S3131_{i} {{ static #r244 = {a}; static {{ this.#r244 += {b}; }} static get() {{ return S3131_{i}.#r244; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3131_{i}({{ q244 = {a} }} = ) {{ return await q244?.(")
				} else {
					format!("function d3131_{i}({{ q244 = {a}, r244 = {b} }} = {{}}) {{ return (q244 ?? 0) + (r244 ?? 1103); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3137_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3137_3137;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1993) + 1;
			let b = (next() % 1667) + 1;
			let programs = [
				format!("async function ag3137_{i}(r245) {{ return (await r245?.s245?.t245) ?? {a}; }}"),
				format!("function* gen3137_{i}(s245) {{ yield s245 ?? {a}; yield {b} * 1567; }}"),
				format!("class S3137_{i} {{ static #s245 = {a}; static {{ this.#s245 += {b}; }} static get() {{ return S3137_{i}.#s245; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3137_{i}({{ r245 = {a} }} = ) {{ return await r245?.(")
				} else {
					format!("function d3137_{i}({{ r245 = {a}, s245 = {b} }} = {{}}) {{ return (r245 ?? 0) + (s245 ?? 1109); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3143_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3143_3143;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1997) + 1;
			let b = (next() % 1669) + 1;
			let programs = [
				format!("async function ag3143_{i}(s246) {{ return (await s246?.t246?.u246) ?? {a}; }}"),
				format!("function* gen3143_{i}(t246) {{ yield t246 ?? {a}; yield {b} * 1571; }}"),
				format!("class S3143_{i} {{ static #t246 = {a}; static {{ this.#t246 += {b}; }} static get() {{ return S3143_{i}.#t246; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3143_{i}({{ s246 = {a} }} = ) {{ return await s246?.(")
				} else {
					format!("function d3143_{i}({{ s246 = {a}, t246 = {b} }} = {{}}) {{ return (s246 ?? 0) + (t246 ?? 1117); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3149_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3149_3149;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 1999) + 1;
			let b = (next() % 1693) + 1;
			let programs = [
				format!("async function ag3149_{i}(t247) {{ return (await t247?.u247?.v247) ?? {a}; }}"),
				format!("function* gen3149_{i}(u247) {{ yield u247 ?? {a}; yield {b} * 1579; }}"),
				format!("class S3149_{i} {{ static #u247 = {a}; static {{ this.#u247 += {b}; }} static get() {{ return S3149_{i}.#u247; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3149_{i}({{ t247 = {a} }} = ) {{ return await t247?.(")
				} else {
					format!("function d3149_{i}({{ t247 = {a}, u247 = {b} }} = {{}}) {{ return (t247 ?? 0) + (u247 ?? 1123); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3155_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3155_3155;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2003) + 1;
			let b = (next() % 1697) + 1;
			let programs = [
				format!("async function ag3155_{i}(u248) {{ return (await u248?.v248?.w248) ?? {a}; }}"),
				format!("function* gen3155_{i}(v248) {{ yield v248 ?? {a}; yield {b} * 1583; }}"),
				format!("class S3155_{i} {{ static #v248 = {a}; static {{ this.#v248 += {b}; }} static get() {{ return S3155_{i}.#v248; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3155_{i}({{ u248 = {a} }} = ) {{ return await u248?.(")
				} else {
					format!("function d3155_{i}({{ u248 = {a}, v248 = {b} }} = {{}}) {{ return (u248 ?? 0) + (v248 ?? 1129); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3161_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3161_3161;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2011) + 1;
			let b = (next() % 1699) + 1;
			let programs = [
				format!("async function ag3161_{i}(v249) {{ return (await v249?.w249?.x249) ?? {a}; }}"),
				format!("function* gen3161_{i}(w249) {{ yield w249 ?? {a}; yield {b} * 1597; }}"),
				format!("class S3161_{i} {{ static #w249 = {a}; static {{ this.#w249 += {b}; }} static get() {{ return S3161_{i}.#w249; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3161_{i}({{ v249 = {a} }} = ) {{ return await v249?.(")
				} else {
					format!("function d3161_{i}({{ v249 = {a}, w249 = {b} }} = {{}}) {{ return (v249 ?? 0) + (w249 ?? 1151); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3167_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3167_3167;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2017) + 1;
			let b = (next() % 1709) + 1;
			let programs = [
				format!("async function ag3167_{i}(w250) {{ return (await w250?.x250?.y250) ?? {a}; }}"),
				format!("function* gen3167_{i}(x250) {{ yield x250 ?? {a}; yield {b} * 1601; }}"),
				format!("class S3167_{i} {{ static #x250 = {a}; static {{ this.#x250 += {b}; }} static get() {{ return S3167_{i}.#x250; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3167_{i}({{ w250 = {a} }} = ) {{ return await w250?.(")
				} else {
					format!("function d3167_{i}({{ w250 = {a}, x250 = {b} }} = {{}}) {{ return (w250 ?? 0) + (x250 ?? 1153); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3173_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3173_3173;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2027) + 1;
			let b = (next() % 1721) + 1;
			let programs = [
				format!("async function ag3173_{i}(x251) {{ return (await x251?.y251?.z251) ?? {a}; }}"),
				format!("function* gen3173_{i}(y251) {{ yield y251 ?? {a}; yield {b} * 1607; }}"),
				format!("class S3173_{i} {{ static #y251 = {a}; static {{ this.#y251 += {b}; }} static get() {{ return S3173_{i}.#y251; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3173_{i}({{ x251 = {a} }} = ) {{ return await x251?.(")
				} else {
					format!("function d3173_{i}({{ x251 = {a}, y251 = {b} }} = {{}}) {{ return (x251 ?? 0) + (y251 ?? 1163); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3179_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3179_3179;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2029) + 1;
			let b = (next() % 1723) + 1;
			let programs = [
				format!("async function ag3179_{i}(y252) {{ return (await y252?.z252?.a253) ?? {a}; }}"),
				format!("function* gen3179_{i}(z252) {{ yield z252 ?? {a}; yield {b} * 1609; }}"),
				format!("class S3179_{i} {{ static #z252 = {a}; static {{ this.#z252 += {b}; }} static get() {{ return S3179_{i}.#z252; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3179_{i}({{ y252 = {a} }} = ) {{ return await y252?.(")
				} else {
					format!("function d3179_{i}({{ y252 = {a}, z252 = {b} }} = {{}}) {{ return (y252 ?? 0) + (z252 ?? 1171); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3185_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3185_3185;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2039) + 1;
			let b = (next() % 1733) + 1;
			let programs = [
				format!("async function ag3185_{i}(z253) {{ return (await z253?.a254?.b254) ?? {a}; }}"),
				format!("function* gen3185_{i}(a254) {{ yield a254 ?? {a}; yield {b} * 1613; }}"),
				format!("class S3185_{i} {{ static #a254 = {a}; static {{ this.#a254 += {b}; }} static get() {{ return S3185_{i}.#a254; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3185_{i}({{ z253 = {a} }} = ) {{ return await z253?.(")
				} else {
					format!("function d3185_{i}({{ z253 = {a}, a254 = {b} }} = {{}}) {{ return (z253 ?? 0) + (a254 ?? 1181); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3191_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3191_3191;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2053) + 1;
			let b = (next() % 1741) + 1;
			let programs = [
				format!("async function ag3191_{i}(a254) {{ return (await a254?.b254?.c254) ?? {a}; }}"),
				format!("function* gen3191_{i}(b254) {{ yield b254 ?? {a}; yield {b} * 1619; }}"),
				format!("class S3191_{i} {{ static #b254 = {a}; static {{ this.#b254 += {b}; }} static get() {{ return S3191_{i}.#b254; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3191_{i}({{ a254 = {a} }} = ) {{ return await a254?.(")
				} else {
					format!("function d3191_{i}({{ a254 = {a}, b254 = {b} }} = {{}}) {{ return (a254 ?? 0) + (b254 ?? 1187); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3197_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3197_3197;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2063) + 1;
			let b = (next() % 1747) + 1;
			let programs = [
				format!("async function ag3197_{i}(b255) {{ return (await b255?.c255?.d255) ?? {a}; }}"),
				format!("function* gen3197_{i}(c255) {{ yield c255 ?? {a}; yield {b} * 1621; }}"),
				format!("class S3197_{i} {{ static #c255 = {a}; static {{ this.#c255 += {b}; }} static get() {{ return S3197_{i}.#c255; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3197_{i}({{ b255 = {a} }} = ) {{ return await b255?.(")
				} else {
					format!("function d3197_{i}({{ b255 = {a}, c255 = {b} }} = {{}}) {{ return (b255 ?? 0) + (c255 ?? 1193); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3203_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3203_3203;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2069) + 1;
			let b = (next() % 1753) + 1;
			let programs = [
				format!("async function ag3203_{i}(c255) {{ return (await c255?.d255?.e255) ?? {a}; }}"),
				format!("function* gen3203_{i}(d255) {{ yield d255 ?? {a}; yield {b} * 1627; }}"),
				format!("class S3203_{i} {{ static #d255 = {a}; static {{ this.#d255 += {b}; }} static get() {{ return S3203_{i}.#d255; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3203_{i}({{ c255 = {a} }} = ) {{ return await c255?.(")
				} else {
					format!("function d3203_{i}({{ c255 = {a}, d255 = {b} }} = {{}}) {{ return (c255 ?? 0) + (d255 ?? 1201); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3209_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3209_3209;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2081) + 1;
			let b = (next() % 1759) + 1;
			let programs = [
				format!("async function ag3209_{i}(e256) {{ return (await e256?.f256?.g256) ?? {a}; }}"),
				format!("function* gen3209_{i}(f256) {{ yield f256 ?? {a}; yield {b} * 1637; }}"),
				format!("class S3209_{i} {{ static #f256 = {a}; static {{ this.#f256 += {b}; }} static get() {{ return S3209_{i}.#f256; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3209_{i}({{ e256 = {a} }} = ) {{ return await e256?.(")
				} else {
					format!("function d3209_{i}({{ e256 = {a}, f256 = {b} }} = {{}}) {{ return (e256 ?? 0) + (f256 ?? 1213); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3215_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3215_3215;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2083) + 1;
			let b = (next() % 1777) + 1;
			let programs = [
				format!("async function ag3215_{i}(g257) {{ return (await g257?.h257?.j257) ?? {a}; }}"),
				format!("function* gen3215_{i}(h257) {{ yield h257 ?? {a}; yield {b} * 1657; }}"),
				format!("class S3215_{i} {{ static #h257 = {a}; static {{ this.#h257 += {b}; }} static get() {{ return S3215_{i}.#h257; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3215_{i}({{ g257 = {a} }} = ) {{ return await g257?.(")
				} else {
					format!("function d3215_{i}({{ g257 = {a}, h257 = {b} }} = {{}}) {{ return (g257 ?? 0) + (h257 ?? 1217); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3221_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3221_3221;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2087) + 1;
			let b = (next() % 1783) + 1;
			let programs = [
				format!("async function ag3221_{i}(h258) {{ return (await h258?.j258?.k258) ?? {a}; }}"),
				format!("function* gen3221_{i}(j258) {{ yield j258 ?? {a}; yield {b} * 1663; }}"),
				format!("class S3221_{i} {{ static #j258 = {a}; static {{ this.#j258 += {b}; }} static get() {{ return S3221_{i}.#j258; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3221_{i}({{ h258 = {a} }} = ) {{ return await h258?.(")
				} else {
					format!("function d3221_{i}({{ h258 = {a}, j258 = {b} }} = {{}}) {{ return (h258 ?? 0) + (j258 ?? 1223); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3227_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3227_3227;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2089) + 1;
			let b = (next() % 1787) + 1;
			let programs = [
				format!("async function ag3227_{i}(j259) {{ return (await j259?.k259?.m259) ?? {a}; }}"),
				format!("function* gen3227_{i}(k259) {{ yield k259 ?? {a}; yield {b} * 1667; }}"),
				format!("class S3227_{i} {{ static #k259 = {a}; static {{ this.#k259 += {b}; }} static get() {{ return S3227_{i}.#k259; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3227_{i}({{ j259 = {a} }} = ) {{ return await j259?.(")
				} else {
					format!("function d3227_{i}({{ j259 = {a}, k259 = {b} }} = {{}}) {{ return (j259 ?? 0) + (k259 ?? 1229); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3233_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3233_3233;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2099) + 1;
			let b = (next() % 1789) + 1;
			let programs = [
				format!("async function ag3233_{i}(k260) {{ return (await k260?.m260?.n260) ?? {a}; }}"),
				format!("function* gen3233_{i}(m260) {{ yield m260 ?? {a}; yield {b} * 1669; }}"),
				format!("class S3233_{i} {{ static #m260 = {a}; static {{ this.#m260 += {b}; }} static get() {{ return S3233_{i}.#m260; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3233_{i}({{ k260 = {a} }} = ) {{ return await k260?.(")
				} else {
					format!("function d3233_{i}({{ k260 = {a}, m260 = {b} }} = {{}}) {{ return (k260 ?? 0) + (m260 ?? 1231); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3239_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3239_3239;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2111) + 1;
			let b = (next() % 1791) + 1;
			let programs = [
				format!("async function ag3239_{i}(m261) {{ return (await m261?.n261?.p261) ?? {a}; }}"),
				format!("function* gen3239_{i}(n261) {{ yield n261 ?? {a}; yield {b} * 1693; }}"),
				format!("class S3239_{i} {{ static #n261 = {a}; static {{ this.#n261 += {b}; }} static get() {{ return S3239_{i}.#n261; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3239_{i}({{ m261 = {a} }} = ) {{ return await m261?.(")
				} else {
					format!("function d3239_{i}({{ m261 = {a}, n261 = {b} }} = {{}}) {{ return (m261 ?? 0) + (n261 ?? 1237); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3245_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3245_3245;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2113) + 1;
			let b = (next() % 1793) + 1;
			let programs = [
				format!("async function ag3245_{i}(n262) {{ return (await n262?.p262?.q262) ?? {a}; }}"),
				format!("function* gen3245_{i}(p262) {{ yield p262 ?? {a}; yield {b} * 1697; }}"),
				format!("class S3245_{i} {{ static #p262 = {a}; static {{ this.#p262 += {b}; }} static get() {{ return S3245_{i}.#p262; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3245_{i}({{ n262 = {a} }} = ) {{ return await n262?.(")
				} else {
					format!("function d3245_{i}({{ n262 = {a}, p262 = {b} }} = {{}}) {{ return (n262 ?? 0) + (p262 ?? 1249); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3251_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3251_3251;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2129) + 1;
			let b = (next() % 1799) + 1;
			let programs = [
				format!("async function ag3251_{i}(p263) {{ return (await p263?.q263?.r263) ?? {a}; }}"),
				format!("function* gen3251_{i}(q263) {{ yield q263 ?? {a}; yield {b} * 1699; }}"),
				format!("class S3251_{i} {{ static #q263 = {a}; static {{ this.#q263 += {b}; }} static get() {{ return S3251_{i}.#q263; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3251_{i}({{ p263 = {a} }} = ) {{ return await p263?.(")
				} else {
					format!("function d3251_{i}({{ p263 = {a}, q263 = {b} }} = {{}}) {{ return (p263 ?? 0) + (q263 ?? 1259); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3257_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3257_3257;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2131) + 1;
			let b = (next() % 1801) + 1;
			let programs = [
				format!("async function ag3257_{i}(q264) {{ return (await q264?.r264?.s264) ?? {a}; }}"),
				format!("function* gen3257_{i}(r264) {{ yield r264 ?? {a}; yield {b} * 1709; }}"),
				format!("class S3257_{i} {{ static #r264 = {a}; static {{ this.#r264 += {b}; }} static get() {{ return S3257_{i}.#r264; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3257_{i}({{ q264 = {a} }} = ) {{ return await q264?.(")
				} else {
					format!("function d3257_{i}({{ q264 = {a}, r264 = {b} }} = {{}}) {{ return (q264 ?? 0) + (r264 ?? 1277); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3263_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3263_3263;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2137) + 1;
			let b = (next() % 1811) + 1;
			let programs = [
				format!("async function ag3263_{i}(r265) {{ return (await r265?.s265?.t265) ?? {a}; }}"),
				format!("function* gen3263_{i}(s265) {{ yield s265 ?? {a}; yield {b} * 1721; }}"),
				format!("class S3263_{i} {{ static #s265 = {a}; static {{ this.#s265 += {b}; }} static get() {{ return S3263_{i}.#s265; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3263_{i}({{ r265 = {a} }} = ) {{ return await r265?.(")
				} else {
					format!("function d3263_{i}({{ r265 = {a}, s265 = {b} }} = {{}}) {{ return (r265 ?? 0) + (s265 ?? 1279); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3269_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3269_3269;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2141) + 1;
			let b = (next() % 1823) + 1;
			let programs = [
				format!("async function ag3269_{i}(s266) {{ return (await s266?.t266?.u266) ?? {a}; }}"),
				format!("function* gen3269_{i}(t266) {{ yield t266 ?? {a}; yield {b} * 1723; }}"),
				format!("class S3269_{i} {{ static #t266 = {a}; static {{ this.#t266 += {b}; }} static get() {{ return S3269_{i}.#t266; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3269_{i}({{ s266 = {a} }} = ) {{ return await s266?.(")
				} else {
					format!("function d3269_{i}({{ s266 = {a}, t266 = {b} }} = {{}}) {{ return (s266 ?? 0) + (t266 ?? 1283); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3275_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3275_3275;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2143) + 1;
			let b = (next() % 1831) + 1;
			let programs = [
				format!("async function ag3275_{i}(t267) {{ return (await t267?.u267?.v267) ?? {a}; }}"),
				format!("function* gen3275_{i}(u267) {{ yield u267 ?? {a}; yield {b} * 1733; }}"),
				format!("class S3275_{i} {{ static #u267 = {a}; static {{ this.#u267 += {b}; }} static get() {{ return S3275_{i}.#u267; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3275_{i}({{ t267 = {a} }} = ) {{ return await t267?.(")
				} else {
					format!("function d3275_{i}({{ t267 = {a}, u267 = {b} }} = {{}}) {{ return (t267 ?? 0) + (u267 ?? 1289); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3281_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3281_3281;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2153) + 1;
			let b = (next() % 1847) + 1;
			let programs = [
				format!("async function ag3281_{i}(u268) {{ return (await u268?.v268?.w268) ?? {a}; }}"),
				format!("function* gen3281_{i}(v268) {{ yield v268 ?? {a}; yield {b} * 1741; }}"),
				format!("class S3281_{i} {{ static #v268 = {a}; static {{ this.#v268 += {b}; }} static get() {{ return S3281_{i}.#v268; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3281_{i}({{ u268 = {a} }} = ) {{ return await u268?.(")
				} else {
					format!("function d3281_{i}({{ u268 = {a}, v268 = {b} }} = {{}}) {{ return (u268 ?? 0) + (v268 ?? 1291); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3287_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3287_3287;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2161) + 1;
			let b = (next() % 1861) + 1;
			let programs = [
				format!("async function ag3287_{i}(v269) {{ return (await v269?.w269?.x269) ?? {a}; }}"),
				format!("function* gen3287_{i}(w269) {{ yield w269 ?? {a}; yield {b} * 1747; }}"),
				format!("class S3287_{i} {{ static #w269 = {a}; static {{ this.#w269 += {b}; }} static get() {{ return S3287_{i}.#w269; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3287_{i}({{ v269 = {a} }} = ) {{ return await v269?.(")
				} else {
					format!("function d3287_{i}({{ v269 = {a}, w269 = {b} }} = {{}}) {{ return (v269 ?? 0) + (w269 ?? 1297); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3293_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3293_3293;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2179) + 1;
			let b = (next() % 1867) + 1;
			let programs = [
				format!("async function ag3293_{i}(w270) {{ return (await w270?.x270?.y270) ?? {a}; }}"),
				format!("function* gen3293_{i}(x270) {{ yield x270 ?? {a}; yield {b} * 1753; }}"),
				format!("class S3293_{i} {{ static #x270 = {a}; static {{ this.#x270 += {b}; }} static get() {{ return S3293_{i}.#x270; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3293_{i}({{ w270 = {a} }} = ) {{ return await w270?.(")
				} else {
					format!("function d3293_{i}({{ w270 = {a}, x270 = {b} }} = {{}}) {{ return (w270 ?? 0) + (x270 ?? 1301); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3299_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3299_3299;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2203) + 1;
			let b = (next() % 1871) + 1;
			let programs = [
				format!("async function ag3299_{i}(x271) {{ return (await x271?.y271?.z271) ?? {a}; }}"),
				format!("function* gen3299_{i}(y271) {{ yield y271 ?? {a}; yield {b} * 1759; }}"),
				format!("class S3299_{i} {{ static #y271 = {a}; static {{ this.#y271 += {b}; }} static get() {{ return S3299_{i}.#y271; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3299_{i}({{ x271 = {a} }} = ) {{ return await x271?.(")
				} else {
					format!("function d3299_{i}({{ x271 = {a}, y271 = {b} }} = {{}}) {{ return (x271 ?? 0) + (y271 ?? 1303); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3305_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3305_3305;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2207) + 1;
			let b = (next() % 1873) + 1;
			let programs = [
				format!("async function ag3305_{i}(y272) {{ return (await y272?.z272?.a272) ?? {a}; }}"),
				format!("function* gen3305_{i}(z272) {{ yield z272 ?? {a}; yield {b} * 1777; }}"),
				format!("class S3305_{i} {{ static #z272 = {a}; static {{ this.#z272 += {b}; }} static get() {{ return S3305_{i}.#z272; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3305_{i}({{ y272 = {a} }} = ) {{ return await y272?.(")
				} else {
					format!("function d3305_{i}({{ y272 = {a}, z272 = {b} }} = {{}}) {{ return (y272 ?? 0) + (z272 ?? 1307); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3311_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3311_3311;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2213) + 1;
			let b = (next() % 1877) + 1;
			let programs = [
				format!("async function ag3311_{i}(z273) {{ return (await z273?.a273?.b273) ?? {a}; }}"),
				format!("function* gen3311_{i}(a273) {{ yield a273 ?? {a}; yield {b} * 1783; }}"),
				format!("class S3311_{i} {{ static #a273 = {a}; static {{ this.#a273 += {b}; }} static get() {{ return S3311_{i}.#a273; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3311_{i}({{ z273 = {a} }} = ) {{ return await z273?.(")
				} else {
					format!("function d3311_{i}({{ z273 = {a}, a273 = {b} }} = {{}}) {{ return (z273 ?? 0) + (a273 ?? 1319); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3317_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3317_3317;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2221) + 1;
			let b = (next() % 1879) + 1;
			let programs = [
				format!("async function ag3317_{i}(a274) {{ return (await a274?.b274?.c274) ?? {a}; }}"),
				format!("function* gen3317_{i}(b274) {{ yield b274 ?? {a}; yield {b} * 1787; }}"),
				format!("class S3317_{i} {{ static #b274 = {a}; static {{ this.#b274 += {b}; }} static get() {{ return S3317_{i}.#b274; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3317_{i}({{ a274 = {a} }} = ) {{ return await a274?.(")
				} else {
					format!("function d3317_{i}({{ a274 = {a}, b274 = {b} }} = {{}}) {{ return (a274 ?? 0) + (b274 ?? 1321); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3323_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3323_3323;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2237) + 1;
			let b = (next() % 1889) + 1;
			let programs = [
				format!("async function ag3323_{i}(b275) {{ return (await b275?.c275?.d275) ?? {a}; }}"),
				format!("function* gen3323_{i}(c275) {{ yield c275 ?? {a}; yield {b} * 1789; }}"),
				format!("class S3323_{i} {{ static #c275 = {a}; static {{ this.#c275 += {b}; }} static get() {{ return S3323_{i}.#c275; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3323_{i}({{ b275 = {a} }} = ) {{ return await b275?.(")
				} else {
					format!("function d3323_{i}({{ b275 = {a}, c275 = {b} }} = {{}}) {{ return (b275 ?? 0) + (c275 ?? 1327); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3329_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3329_3329;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2239) + 1;
			let b = (next() % 1901) + 1;
			let programs = [
				format!("async function ag3329_{i}(c276) {{ return (await c276?.d276?.e276) ?? {a}; }}"),
				format!("function* gen3329_{i}(d276) {{ yield d276 ?? {a}; yield {b} * 1801; }}"),
				format!("class S3329_{i} {{ static #d276 = {a}; static {{ this.#d276 += {b}; }} static get() {{ return S3329_{i}.#d276; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3329_{i}({{ c276 = {a} }} = ) {{ return await c276?.(")
				} else {
					format!("function d3329_{i}({{ c276 = {a}, d276 = {b} }} = {{}}) {{ return (c276 ?? 0) + (d276 ?? 1361); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3335_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3335_3335;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2245) + 1;
			let b = (next() % 1907) + 1;
			let programs = [
				format!("async function ag3335_{i}(c282) {{ return (await c282?.d282?.e282) ?? {a}; }}"),
				format!("function* gen3335_{i}(d282) {{ yield d282 ?? {a}; yield {b} * 1807; }}"),
				format!("class S3335_{i} {{ static #d282 = {a}; static {{ this.#d282 += {b}; }} static get() {{ return S3335_{i}.#d282; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3335_{i}({{ c282 = {a} }} = ) {{ return await c282?.(")
				} else {
					format!("function d3335_{i}({{ c282 = {a}, d282 = {b} }} = {{}}) {{ return (c282 ?? 0) + (d282 ?? 1367); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3341_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3341_3341;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2251) + 1;
			let b = (next() % 1913) + 1;
			let programs = [
				format!("async function ag3341_{i}(c288) {{ return (await c288?.d288?.e288) ?? {a}; }}"),
				format!("function* gen3341_{i}(d288) {{ yield d288 ?? {a}; yield {b} * 1813; }}"),
				format!("class S3341_{i} {{ static #d288 = {a}; static {{ this.#d288 += {b}; }} static get() {{ return S3341_{i}.#d288; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3341_{i}({{ c288 = {a} }} = ) {{ return await c288?.(")
				} else {
					format!("function d3341_{i}({{ c288 = {a}, d288 = {b} }} = {{}}) {{ return (c288 ?? 0) + (d288 ?? 1373); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3347_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3347_3347;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2257) + 1;
			let b = (next() % 1919) + 1;
			let programs = [
				format!("async function ag3347_{i}(c294) {{ return (await c294?.d294?.e294) ?? {a}; }}"),
				format!("function* gen3347_{i}(d294) {{ yield d294 ?? {a}; yield {b} * 1819; }}"),
				format!("class S3347_{i} {{ static #d294 = {a}; static {{ this.#d294 += {b}; }} static get() {{ return S3347_{i}.#d294; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3347_{i}({{ c294 = {a} }} = ) {{ return await c294?.(")
				} else {
					format!("function d3347_{i}({{ c294 = {a}, d294 = {b} }} = {{}}) {{ return (c294 ?? 0) + (d294 ?? 1379); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3353_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3353_3353;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2263) + 1;
			let b = (next() % 1925) + 1;
			let programs = [
				format!("async function ag3353_{i}(c300) {{ return (await c300?.d300?.e300) ?? {a}; }}"),
				format!("function* gen3353_{i}(d300) {{ yield d300 ?? {a}; yield {b} * 1825; }}"),
				format!("class S3353_{i} {{ static #d300 = {a}; static {{ this.#d300 += {b}; }} static get() {{ return S3353_{i}.#d300; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3353_{i}({{ c300 = {a} }} = ) {{ return await c300?.(")
				} else {
					format!("function d3353_{i}({{ c300 = {a}, d300 = {b} }} = {{}}) {{ return (c300 ?? 0) + (d300 ?? 1385); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3359_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3359_3359;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2269) + 1;
			let b = (next() % 1931) + 1;
			let programs = [
				format!("async function ag3359_{i}(c306) {{ return (await c306?.d306?.e306) ?? {a}; }}"),
				format!("function* gen3359_{i}(d306) {{ yield d306 ?? {a}; yield {b} * 1831; }}"),
				format!("class S3359_{i} {{ static #d306 = {a}; static {{ this.#d306 += {b}; }} static get() {{ return S3359_{i}.#d306; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3359_{i}({{ c306 = {a} }} = ) {{ return await c306?.(")
				} else {
					format!("function d3359_{i}({{ c306 = {a}, d306 = {b} }} = {{}}) {{ return (c306 ?? 0) + (d306 ?? 1391); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3365_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3365_3365;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2275) + 1;
			let b = (next() % 1937) + 1;
			let programs = [
				format!("async function ag3365_{i}(c312) {{ return (await c312?.d312?.e312) ?? {a}; }}"),
				format!("function* gen3365_{i}(d312) {{ yield d312 ?? {a}; yield {b} * 1837; }}"),
				format!("class S3365_{i} {{ static #d312 = {a}; static {{ this.#d312 += {b}; }} static get() {{ return S3365_{i}.#d312; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3365_{i}({{ c312 = {a} }} = ) {{ return await c312?.(")
				} else {
					format!("function d3365_{i}({{ c312 = {a}, d312 = {b} }} = {{}}) {{ return (c312 ?? 0) + (d312 ?? 1397); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3371_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3371_3371;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2281) + 1;
			let b = (next() % 1943) + 1;
			let programs = [
				format!("async function ag3371_{i}(c318) {{ return (await c318?.d318?.e318) ?? {a}; }}"),
				format!("function* gen3371_{i}(d318) {{ yield d318 ?? {a}; yield {b} * 1843; }}"),
				format!("class S3371_{i} {{ static #d318 = {a}; static {{ this.#d318 += {b}; }} static get() {{ return S3371_{i}.#d318; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3371_{i}({{ c318 = {a} }} = ) {{ return await c318?.(")
				} else {
					format!("function d3371_{i}({{ c318 = {a}, d318 = {b} }} = {{}}) {{ return (c318 ?? 0) + (d318 ?? 1403); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3377_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3377_3377;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2287) + 1;
			let b = (next() % 1949) + 1;
			let programs = [
				format!("async function ag3377_{i}(c324) {{ return (await c324?.d324?.e324) ?? {a}; }}"),
				format!("function* gen3377_{i}(d324) {{ yield d324 ?? {a}; yield {b} * 1849; }}"),
				format!("class S3377_{i} {{ static #d324 = {a}; static {{ this.#d324 += {b}; }} static get() {{ return S3377_{i}.#d324; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3377_{i}({{ c324 = {a} }} = ) {{ return await c324?.(")
				} else {
					format!("function d3377_{i}({{ c324 = {a}, d324 = {b} }} = {{}}) {{ return (c324 ?? 0) + (d324 ?? 1409); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3383_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3383_3383;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2293) + 1;
			let b = (next() % 1955) + 1;
			let programs = [
				format!("async function ag3383_{i}(c330) {{ return (await c330?.d330?.e330) ?? {a}; }}"),
				format!("function* gen3383_{i}(d330) {{ yield d330 ?? {a}; yield {b} * 1855; }}"),
				format!("class S3383_{i} {{ static #d330 = {a}; static {{ this.#d330 += {b}; }} static get() {{ return S3383_{i}.#d330; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3383_{i}({{ c330 = {a} }} = ) {{ return await c330?.(")
				} else {
					format!("function d3383_{i}({{ c330 = {a}, d330 = {b} }} = {{}}) {{ return (c330 ?? 0) + (d330 ?? 1415); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3389_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3389_3389;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2299) + 1;
			let b = (next() % 1961) + 1;
			let programs = [
				format!("async function ag3389_{i}(c336) {{ return (await c336?.d336?.e336) ?? {a}; }}"),
				format!("function* gen3389_{i}(d336) {{ yield d336 ?? {a}; yield {b} * 1861; }}"),
				format!("class S3389_{i} {{ static #d336 = {a}; static {{ this.#d336 += {b}; }} static get() {{ return S3389_{i}.#d336; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3389_{i}({{ c336 = {a} }} = ) {{ return await c336?.(")
				} else {
					format!("function d3389_{i}({{ c336 = {a}, d336 = {b} }} = {{}}) {{ return (c336 ?? 0) + (d336 ?? 1421); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3395_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3395_3395;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2305) + 1;
			let b = (next() % 1967) + 1;
			let programs = [
				format!("async function ag3395_{i}(c342) {{ return (await c342?.d342?.e342) ?? {a}; }}"),
				format!("function* gen3395_{i}(d342) {{ yield d342 ?? {a}; yield {b} * 1867; }}"),
				format!("class S3395_{i} {{ static #d342 = {a}; static {{ this.#d342 += {b}; }} static get() {{ return S3395_{i}.#d342; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3395_{i}({{ c342 = {a} }} = ) {{ return await c342?.(")
				} else {
					format!("function d3395_{i}({{ c342 = {a}, d342 = {b} }} = {{}}) {{ return (c342 ?? 0) + (d342 ?? 1427); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3401_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3401_3401;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2311) + 1;
			let b = (next() % 1973) + 1;
			let programs = [
				format!("async function ag3401_{i}(c348) {{ return (await c348?.d348?.e348) ?? {a}; }}"),
				format!("function* gen3401_{i}(d348) {{ yield d348 ?? {a}; yield {b} * 1873; }}"),
				format!("class S3401_{i} {{ static #d348 = {a}; static {{ this.#d348 += {b}; }} static get() {{ return S3401_{i}.#d348; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3401_{i}({{ c348 = {a} }} = ) {{ return await c348?.(")
				} else {
					format!("function d3401_{i}({{ c348 = {a}, d348 = {b} }} = {{}}) {{ return (c348 ?? 0) + (d348 ?? 1433); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3407_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3407_3407;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2317) + 1;
			let b = (next() % 1979) + 1;
			let programs = [
				format!("async function ag3407_{i}(c354) {{ return (await c354?.d354?.e354) ?? {a}; }}"),
				format!("function* gen3407_{i}(d354) {{ yield d354 ?? {a}; yield {b} * 1879; }}"),
				format!("class S3407_{i} {{ static #d354 = {a}; static {{ this.#d354 += {b}; }} static get() {{ return S3407_{i}.#d354; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3407_{i}({{ c354 = {a} }} = ) {{ return await c354?.(")
				} else {
					format!("function d3407_{i}({{ c354 = {a}, d354 = {b} }} = {{}}) {{ return (c354 ?? 0) + (d354 ?? 1439); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3413_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3413_3413;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2323) + 1;
			let b = (next() % 1985) + 1;
			let programs = [
				format!("async function ag3413_{i}(c360) {{ return (await c360?.d360?.e360) ?? {a}; }}"),
				format!("function* gen3413_{i}(d360) {{ yield d360 ?? {a}; yield {b} * 1885; }}"),
				format!("class S3413_{i} {{ static #d360 = {a}; static {{ this.#d360 += {b}; }} static get() {{ return S3413_{i}.#d360; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3413_{i}({{ c360 = {a} }} = ) {{ return await c360?.(")
				} else {
					format!("function d3413_{i}({{ c360 = {a}, d360 = {b} }} = {{}}) {{ return (c360 ?? 0) + (d360 ?? 1445); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3419_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3419_3419;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2329) + 1;
			let b = (next() % 1991) + 1;
			let programs = [
				format!("async function ag3419_{i}(c366) {{ return (await c366?.d366?.e366) ?? {a}; }}"),
				format!("function* gen3419_{i}(d366) {{ yield d366 ?? {a}; yield {b} * 1891; }}"),
				format!("class S3419_{i} {{ static #d366 = {a}; static {{ this.#d366 += {b}; }} static get() {{ return S3419_{i}.#d366; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3419_{i}({{ c366 = {a} }} = ) {{ return await c366?.(")
				} else {
					format!("function d3419_{i}({{ c366 = {a}, d366 = {b} }} = {{}}) {{ return (c366 ?? 0) + (d366 ?? 1451); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3425_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3425_3425;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2335) + 1;
			let b = (next() % 1997) + 1;
			let programs = [
				format!("async function ag3425_{i}(c372) {{ return (await c372?.d372?.e372) ?? {a}; }}"),
				format!("function* gen3425_{i}(d372) {{ yield d372 ?? {a}; yield {b} * 1897; }}"),
				format!("class S3425_{i} {{ static #d372 = {a}; static {{ this.#d372 += {b}; }} static get() {{ return S3425_{i}.#d372; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3425_{i}({{ c372 = {a} }} = ) {{ return await c372?.(")
				} else {
					format!("function d3425_{i}({{ c372 = {a}, d372 = {b} }} = {{}}) {{ return (c372 ?? 0) + (d372 ?? 1457); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3431_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3431_3431;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2341) + 1;
			let b = (next() % 2003) + 1;
			let programs = [
				format!("async function ag3431_{i}(c378) {{ return (await c378?.d378?.e378) ?? {a}; }}"),
				format!("function* gen3431_{i}(d378) {{ yield d378 ?? {a}; yield {b} * 1903; }}"),
				format!("class S3431_{i} {{ static #d378 = {a}; static {{ this.#d378 += {b}; }} static get() {{ return S3431_{i}.#d378; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3431_{i}({{ c378 = {a} }} = ) {{ return await c378?.(")
				} else {
					format!("function d3431_{i}({{ c378 = {a}, d378 = {b} }} = {{}}) {{ return (c378 ?? 0) + (d378 ?? 1463); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3437_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3437_3437;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2347) + 1;
			let b = (next() % 2009) + 1;
			let programs = [
				format!("async function ag3437_{i}(c384) {{ return (await c384?.d384?.e384) ?? {a}; }}"),
				format!("function* gen3437_{i}(d384) {{ yield d384 ?? {a}; yield {b} * 1909; }}"),
				format!("class S3437_{i} {{ static #d384 = {a}; static {{ this.#d384 += {b}; }} static get() {{ return S3437_{i}.#d384; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3437_{i}({{ c384 = {a} }} = ) {{ return await c384?.(")
				} else {
					format!("function d3437_{i}({{ c384 = {a}, d384 = {b} }} = {{}}) {{ return (c384 ?? 0) + (d384 ?? 1469); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3443_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3443_3443;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2353) + 1;
			let b = (next() % 2015) + 1;
			let programs = [
				format!("async function ag3443_{i}(c390) {{ return (await c390?.d390?.e390) ?? {a}; }}"),
				format!("function* gen3443_{i}(d390) {{ yield d390 ?? {a}; yield {b} * 1915; }}"),
				format!("class S3443_{i} {{ static #d390 = {a}; static {{ this.#d390 += {b}; }} static get() {{ return S3443_{i}.#d390; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3443_{i}({{ c390 = {a} }} = ) {{ return await c390?.(")
				} else {
					format!("function d3443_{i}({{ c390 = {a}, d390 = {b} }} = {{}}) {{ return (c390 ?? 0) + (d390 ?? 1475); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3449_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3449_3449;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2359) + 1;
			let b = (next() % 2021) + 1;
			let programs = [
				format!("async function ag3449_{i}(c396) {{ return (await c396?.d396?.e396) ?? {a}; }}"),
				format!("function* gen3449_{i}(d396) {{ yield d396 ?? {a}; yield {b} * 1921; }}"),
				format!("class S3449_{i} {{ static #d396 = {a}; static {{ this.#d396 += {b}; }} static get() {{ return S3449_{i}.#d396; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3449_{i}({{ c396 = {a} }} = ) {{ return await c396?.(")
				} else {
					format!("function d3449_{i}({{ c396 = {a}, d396 = {b} }} = {{}}) {{ return (c396 ?? 0) + (d396 ?? 1481); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3455_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3455_3455;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2365) + 1;
			let b = (next() % 2027) + 1;
			let programs = [
				format!("async function ag3455_{i}(c402) {{ return (await c402?.d402?.e402) ?? {a}; }}"),
				format!("function* gen3455_{i}(d402) {{ yield d402 ?? {a}; yield {b} * 1927; }}"),
				format!("class S3455_{i} {{ static #d402 = {a}; static {{ this.#d402 += {b}; }} static get() {{ return S3455_{i}.#d402; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3455_{i}({{ c402 = {a} }} = ) {{ return await c402?.(")
				} else {
					format!("function d3455_{i}({{ c402 = {a}, d402 = {b} }} = {{}}) {{ return (c402 ?? 0) + (d402 ?? 1487); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3461_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3461_3461;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2371) + 1;
			let b = (next() % 2033) + 1;
			let programs = [
				format!("async function ag3461_{i}(c408) {{ return (await c408?.d408?.e408) ?? {a}; }}"),
				format!("function* gen3461_{i}(d408) {{ yield d408 ?? {a}; yield {b} * 1933; }}"),
				format!("class S3461_{i} {{ static #d408 = {a}; static {{ this.#d408 += {b}; }} static get() {{ return S3461_{i}.#d408; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3461_{i}({{ c408 = {a} }} = ) {{ return await c408?.(")
				} else {
					format!("function d3461_{i}({{ c408 = {a}, d408 = {b} }} = {{}}) {{ return (c408 ?? 0) + (d408 ?? 1493); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3467_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3467_3467;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2377) + 1;
			let b = (next() % 2039) + 1;
			let programs = [
				format!("async function ag3467_{i}(c414) {{ return (await c414?.d414?.e414) ?? {a}; }}"),
				format!("function* gen3467_{i}(d414) {{ yield d414 ?? {a}; yield {b} * 1939; }}"),
				format!("class S3467_{i} {{ static #d414 = {a}; static {{ this.#d414 += {b}; }} static get() {{ return S3467_{i}.#d414; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3467_{i}({{ c414 = {a} }} = ) {{ return await c414?.(")
				} else {
					format!("function d3467_{i}({{ c414 = {a}, d414 = {b} }} = {{}}) {{ return (c414 ?? 0) + (d414 ?? 1499); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3473_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3473_3473;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2383) + 1;
			let b = (next() % 2045) + 1;
			let programs = [
				format!("async function ag3473_{i}(c420) {{ return (await c420?.d420?.e420) ?? {a}; }}"),
				format!("function* gen3473_{i}(d420) {{ yield d420 ?? {a}; yield {b} * 1945; }}"),
				format!("class S3473_{i} {{ static #d420 = {a}; static {{ this.#d420 += {b}; }} static get() {{ return S3473_{i}.#d420; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3473_{i}({{ c420 = {a} }} = ) {{ return await c420?.(")
				} else {
					format!("function d3473_{i}({{ c420 = {a}, d420 = {b} }} = {{}}) {{ return (c420 ?? 0) + (d420 ?? 1505); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3479_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3479_3479;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2389) + 1;
			let b = (next() % 2051) + 1;
			let programs = [
				format!("async function ag3479_{i}(c426) {{ return (await c426?.d426?.e426) ?? {a}; }}"),
				format!("function* gen3479_{i}(d426) {{ yield d426 ?? {a}; yield {b} * 1951; }}"),
				format!("class S3479_{i} {{ static #d426 = {a}; static {{ this.#d426 += {b}; }} static get() {{ return S3479_{i}.#d426; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3479_{i}({{ c426 = {a} }} = ) {{ return await c426?.(")
				} else {
					format!("function d3479_{i}({{ c426 = {a}, d426 = {b} }} = {{}}) {{ return (c426 ?? 0) + (d426 ?? 1511); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3485_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3485_3485;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2395) + 1;
			let b = (next() % 2057) + 1;
			let programs = [
				format!("async function ag3485_{i}(c432) {{ return (await c432?.d432?.e432) ?? {a}; }}"),
				format!("function* gen3485_{i}(d432) {{ yield d432 ?? {a}; yield {b} * 1957; }}"),
				format!("class S3485_{i} {{ static #d432 = {a}; static {{ this.#d432 += {b}; }} static get() {{ return S3485_{i}.#d432; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3485_{i}({{ c432 = {a} }} = ) {{ return await c432?.(")
				} else {
					format!("function d3485_{i}({{ c432 = {a}, d432 = {b} }} = {{}}) {{ return (c432 ?? 0) + (d432 ?? 1517); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3491_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3491_3491;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2401) + 1;
			let b = (next() % 2063) + 1;
			let programs = [
				format!("async function ag3491_{i}(c438) {{ return (await c438?.d438?.e438) ?? {a}; }}"),
				format!("function* gen3491_{i}(d438) {{ yield d438 ?? {a}; yield {b} * 1963; }}"),
				format!("class S3491_{i} {{ static #d438 = {a}; static {{ this.#d438 += {b}; }} static get() {{ return S3491_{i}.#d438; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3491_{i}({{ c438 = {a} }} = ) {{ return await c438?.(")
				} else {
					format!("function d3491_{i}({{ c438 = {a}, d438 = {b} }} = {{}}) {{ return (c438 ?? 0) + (d438 ?? 1523); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3497_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3497_3497;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2407) + 1;
			let b = (next() % 2069) + 1;
			let programs = [
				format!("async function ag3497_{i}(c444) {{ return (await c444?.d444?.e444) ?? {a}; }}"),
				format!("function* gen3497_{i}(d444) {{ yield d444 ?? {a}; yield {b} * 1969; }}"),
				format!("class S3497_{i} {{ static #d444 = {a}; static {{ this.#d444 += {b}; }} static get() {{ return S3497_{i}.#d444; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3497_{i}({{ c444 = {a} }} = ) {{ return await c444?.(")
				} else {
					format!("function d3497_{i}({{ c444 = {a}, d444 = {b} }} = {{}}) {{ return (c444 ?? 0) + (d444 ?? 1529); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3503_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3503_3503;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2413) + 1;
			let b = (next() % 2075) + 1;
			let programs = [
				format!("async function ag3503_{i}(c450) {{ return (await c450?.d450?.e450) ?? {a}; }}"),
				format!("function* gen3503_{i}(d450) {{ yield d450 ?? {a}; yield {b} * 1975; }}"),
				format!("class S3503_{i} {{ static #d450 = {a}; static {{ this.#d450 += {b}; }} static get() {{ return S3503_{i}.#d450; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3503_{i}({{ c450 = {a} }} = ) {{ return await c450?.(")
				} else {
					format!("function d3503_{i}({{ c450 = {a}, d450 = {b} }} = {{}}) {{ return (c450 ?? 0) + (d450 ?? 1535); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3509_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3509_3509;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2419) + 1;
			let b = (next() % 2081) + 1;
			let programs = [
				format!("async function ag3509_{i}(c456) {{ return (await c456?.d456?.e456) ?? {a}; }}"),
				format!("function* gen3509_{i}(d456) {{ yield d456 ?? {a}; yield {b} * 1981; }}"),
				format!("class S3509_{i} {{ static #d456 = {a}; static {{ this.#d456 += {b}; }} static get() {{ return S3509_{i}.#d456; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3509_{i}({{ c456 = {a} }} = ) {{ return await c456?.(")
				} else {
					format!("function d3509_{i}({{ c456 = {a}, d456 = {b} }} = {{}}) {{ return (c456 ?? 0) + (d456 ?? 1541); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3515_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3515_3515;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2425) + 1;
			let b = (next() % 2087) + 1;
			let programs = [
				format!("async function ag3515_{i}(c462) {{ return (await c462?.d462?.e462) ?? {a}; }}"),
				format!("function* gen3515_{i}(d462) {{ yield d462 ?? {a}; yield {b} * 1987; }}"),
				format!("class S3515_{i} {{ static #d462 = {a}; static {{ this.#d462 += {b}; }} static get() {{ return S3515_{i}.#d462; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3515_{i}({{ c462 = {a} }} = ) {{ return await c462?.(")
				} else {
					format!("function d3515_{i}({{ c462 = {a}, d462 = {b} }} = {{}}) {{ return (c462 ?? 0) + (d462 ?? 1547); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3521_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3521_3521;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2431) + 1;
			let b = (next() % 2093) + 1;
			let programs = [
				format!("async function ag3521_{i}(c468) {{ return (await c468?.d468?.e468) ?? {a}; }}"),
				format!("function* gen3521_{i}(d468) {{ yield d468 ?? {a}; yield {b} * 1993; }}"),
				format!("class S3521_{i} {{ static #d468 = {a}; static {{ this.#d468 += {b}; }} static get() {{ return S3521_{i}.#d468; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3521_{i}({{ c468 = {a} }} = ) {{ return await c468?.(")
				} else {
					format!("function d3521_{i}({{ c468 = {a}, d468 = {b} }} = {{}}) {{ return (c468 ?? 0) + (d468 ?? 1553); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3527_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3527_3527;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2437) + 1;
			let b = (next() % 2099) + 1;
			let programs = [
				format!("async function ag3527_{i}(c474) {{ return (await c474?.d474?.e474) ?? {a}; }}"),
				format!("function* gen3527_{i}(d474) {{ yield d474 ?? {a}; yield {b} * 1999; }}"),
				format!("class S3527_{i} {{ static #d474 = {a}; static {{ this.#d474 += {b}; }} static get() {{ return S3527_{i}.#d474; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3527_{i}({{ c474 = {a} }} = ) {{ return await c474?.(")
				} else {
					format!("function d3527_{i}({{ c474 = {a}, d474 = {b} }} = {{}}) {{ return (c474 ?? 0) + (d474 ?? 1559); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3533_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3533_3533;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2443) + 1;
			let b = (next() % 2105) + 1;
			let programs = [
				format!("async function ag3533_{i}(c480) {{ return (await c480?.d480?.e480) ?? {a}; }}"),
				format!("function* gen3533_{i}(d480) {{ yield d480 ?? {a}; yield {b} * 2005; }}"),
				format!("class S3533_{i} {{ static #d480 = {a}; static {{ this.#d480 += {b}; }} static get() {{ return S3533_{i}.#d480; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3533_{i}({{ c480 = {a} }} = ) {{ return await c480?.(")
				} else {
					format!("function d3533_{i}({{ c480 = {a}, d480 = {b} }} = {{}}) {{ return (c480 ?? 0) + (d480 ?? 1565); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3539_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3539_3539;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2449) + 1;
			let b = (next() % 2111) + 1;
			let programs = [
				format!("async function ag3539_{i}(c486) {{ return (await c486?.d486?.e486) ?? {a}; }}"),
				format!("function* gen3539_{i}(d486) {{ yield d486 ?? {a}; yield {b} * 2011; }}"),
				format!("class S3539_{i} {{ static #d486 = {a}; static {{ this.#d486 += {b}; }} static get() {{ return S3539_{i}.#d486; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3539_{i}({{ c486 = {a} }} = ) {{ return await c486?.(")
				} else {
					format!("function d3539_{i}({{ c486 = {a}, d486 = {b} }} = {{}}) {{ return (c486 ?? 0) + (d486 ?? 1571); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3545_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3545_3545;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2455) + 1;
			let b = (next() % 2117) + 1;
			let programs = [
				format!("async function ag3545_{i}(c492) {{ return (await c492?.d492?.e492) ?? {a}; }}"),
				format!("function* gen3545_{i}(d492) {{ yield d492 ?? {a}; yield {b} * 2017; }}"),
				format!("class S3545_{i} {{ static #d492 = {a}; static {{ this.#d492 += {b}; }} static get() {{ return S3545_{i}.#d492; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3545_{i}({{ c492 = {a} }} = ) {{ return await c492?.(")
				} else {
					format!("function d3545_{i}({{ c492 = {a}, d492 = {b} }} = {{}}) {{ return (c492 ?? 0) + (d492 ?? 1577); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3551_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3551_3551;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2461) + 1;
			let b = (next() % 2123) + 1;
			let programs = [
				format!("async function ag3551_{i}(c498) {{ return (await c498?.d498?.e498) ?? {a}; }}"),
				format!("function* gen3551_{i}(d498) {{ yield d498 ?? {a}; yield {b} * 2023; }}"),
				format!("class S3551_{i} {{ static #d498 = {a}; static {{ this.#d498 += {b}; }} static get() {{ return S3551_{i}.#d498; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3551_{i}({{ c498 = {a} }} = ) {{ return await c498?.(")
				} else {
					format!("function d3551_{i}({{ c498 = {a}, d498 = {b} }} = {{}}) {{ return (c498 ?? 0) + (d498 ?? 1583); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3557_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3557_3557;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2467) + 1;
			let b = (next() % 2129) + 1;
			let programs = [
				format!("async function ag3557_{i}(c504) {{ return (await c504?.d504?.e504) ?? {a}; }}"),
				format!("function* gen3557_{i}(d504) {{ yield d504 ?? {a}; yield {b} * 2029; }}"),
				format!("class S3557_{i} {{ static #d504 = {a}; static {{ this.#d504 += {b}; }} static get() {{ return S3557_{i}.#d504; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3557_{i}({{ c504 = {a} }} = ) {{ return await c504?.(")
				} else {
					format!("function d3557_{i}({{ c504 = {a}, d504 = {b} }} = {{}}) {{ return (c504 ?? 0) + (d504 ?? 1589); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3563_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3563_3563;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2473) + 1;
			let b = (next() % 2135) + 1;
			let programs = [
				format!("async function ag3563_{i}(c510) {{ return (await c510?.d510?.e510) ?? {a}; }}"),
				format!("function* gen3563_{i}(d510) {{ yield d510 ?? {a}; yield {b} * 2035; }}"),
				format!("class S3563_{i} {{ static #d510 = {a}; static {{ this.#d510 += {b}; }} static get() {{ return S3563_{i}.#d510; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3563_{i}({{ c510 = {a} }} = ) {{ return await c510?.(")
				} else {
					format!("function d3563_{i}({{ c510 = {a}, d510 = {b} }} = {{}}) {{ return (c510 ?? 0) + (d510 ?? 1595); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3569_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3569_3569;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2479) + 1;
			let b = (next() % 2141) + 1;
			let programs = [
				format!("async function ag3569_{i}(c516) {{ return (await c516?.d516?.e516) ?? {a}; }}"),
				format!("function* gen3569_{i}(d516) {{ yield d516 ?? {a}; yield {b} * 2041; }}"),
				format!("class S3569_{i} {{ static #d516 = {a}; static {{ this.#d516 += {b}; }} static get() {{ return S3569_{i}.#d516; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3569_{i}({{ c516 = {a} }} = ) {{ return await c516?.(")
				} else {
					format!("function d3569_{i}({{ c516 = {a}, d516 = {b} }} = {{}}) {{ return (c516 ?? 0) + (d516 ?? 1601); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3575_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3575_3575;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2485) + 1;
			let b = (next() % 2147) + 1;
			let programs = [
				format!("async function ag3575_{i}(c522) {{ return (await c522?.d522?.e522) ?? {a}; }}"),
				format!("function* gen3575_{i}(d522) {{ yield d522 ?? {a}; yield {b} * 2047; }}"),
				format!("class S3575_{i} {{ static #d522 = {a}; static {{ this.#d522 += {b}; }} static get() {{ return S3575_{i}.#d522; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3575_{i}({{ c522 = {a} }} = ) {{ return await c522?.(")
				} else {
					format!("function d3575_{i}({{ c522 = {a}, d522 = {b} }} = {{}}) {{ return (c522 ?? 0) + (d522 ?? 1607); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3581_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3581_3581;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2491) + 1;
			let b = (next() % 2153) + 1;
			let programs = [
				format!("async function ag3581_{i}(c528) {{ return (await c528?.d528?.e528) ?? {a}; }}"),
				format!("function* gen3581_{i}(d528) {{ yield d528 ?? {a}; yield {b} * 2053; }}"),
				format!("class S3581_{i} {{ static #d528 = {a}; static {{ this.#d528 += {b}; }} static get() {{ return S3581_{i}.#d528; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3581_{i}({{ c528 = {a} }} = ) {{ return await c528?.(")
				} else {
					format!("function d3581_{i}({{ c528 = {a}, d528 = {b} }} = {{}}) {{ return (c528 ?? 0) + (d528 ?? 1613); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3587_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3587_3587;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2497) + 1;
			let b = (next() % 2159) + 1;
			let programs = [
				format!("async function ag3587_{i}(c534) {{ return (await c534?.d534?.e534) ?? {a}; }}"),
				format!("function* gen3587_{i}(d534) {{ yield d534 ?? {a}; yield {b} * 2059; }}"),
				format!("class S3587_{i} {{ static #d534 = {a}; static {{ this.#d534 += {b}; }} static get() {{ return S3587_{i}.#d534; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3587_{i}({{ c534 = {a} }} = ) {{ return await c534?.(")
				} else {
					format!("function d3587_{i}({{ c534 = {a}, d534 = {b} }} = {{}}) {{ return (c534 ?? 0) + (d534 ?? 1619); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3593_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3593_3593;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2503) + 1;
			let b = (next() % 2165) + 1;
			let programs = [
				format!("async function ag3593_{i}(c540) {{ return (await c540?.d540?.e540) ?? {a}; }}"),
				format!("function* gen3593_{i}(d540) {{ yield d540 ?? {a}; yield {b} * 2065; }}"),
				format!("class S3593_{i} {{ static #d540 = {a}; static {{ this.#d540 += {b}; }} static get() {{ return S3593_{i}.#d540; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3593_{i}({{ c540 = {a} }} = ) {{ return await c540?.(")
				} else {
					format!("function d3593_{i}({{ c540 = {a}, d540 = {b} }} = {{}}) {{ return (c540 ?? 0) + (d540 ?? 1625); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3599_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3599_3599;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2509) + 1;
			let b = (next() % 2171) + 1;
			let programs = [
				format!("async function ag3599_{i}(c546) {{ return (await c546?.d546?.e546) ?? {a}; }}"),
				format!("function* gen3599_{i}(d546) {{ yield d546 ?? {a}; yield {b} * 2071; }}"),
				format!("class S3599_{i} {{ static #d546 = {a}; static {{ this.#d546 += {b}; }} static get() {{ return S3599_{i}.#d546; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3599_{i}({{ c546 = {a} }} = ) {{ return await c546?.(")
				} else {
					format!("function d3599_{i}({{ c546 = {a}, d546 = {b} }} = {{}}) {{ return (c546 ?? 0) + (d546 ?? 1631); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3605_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3605_3605;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2515) + 1;
			let b = (next() % 2177) + 1;
			let programs = [
				format!("async function ag3605_{i}(c552) {{ return (await c552?.d552?.e552) ?? {a}; }}"),
				format!("function* gen3605_{i}(d552) {{ yield d552 ?? {a}; yield {b} * 2077; }}"),
				format!("class S3605_{i} {{ static #d552 = {a}; static {{ this.#d552 += {b}; }} static get() {{ return S3605_{i}.#d552; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3605_{i}({{ c552 = {a} }} = ) {{ return await c552?.(")
				} else {
					format!("function d3605_{i}({{ c552 = {a}, d552 = {b} }} = {{}}) {{ return (c552 ?? 0) + (d552 ?? 1637); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3611_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3611_3611;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2521) + 1;
			let b = (next() % 2183) + 1;
			let programs = [
				format!("async function ag3611_{i}(c558) {{ return (await c558?.d558?.e558) ?? {a}; }}"),
				format!("function* gen3611_{i}(d558) {{ yield d558 ?? {a}; yield {b} * 2083; }}"),
				format!("class S3611_{i} {{ static #d558 = {a}; static {{ this.#d558 += {b}; }} static get() {{ return S3611_{i}.#d558; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3611_{i}({{ c558 = {a} }} = ) {{ return await c558?.(")
				} else {
					format!("function d3611_{i}({{ c558 = {a}, d558 = {b} }} = {{}}) {{ return (c558 ?? 0) + (d558 ?? 1643); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3617_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3617_3617;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2527) + 1;
			let b = (next() % 2189) + 1;
			let programs = [
				format!("async function ag3617_{i}(c564) {{ return (await c564?.d564?.e564) ?? {a}; }}"),
				format!("function* gen3617_{i}(d564) {{ yield d564 ?? {a}; yield {b} * 2089; }}"),
				format!("class S3617_{i} {{ static #d564 = {a}; static {{ this.#d564 += {b}; }} static get() {{ return S3617_{i}.#d564; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3617_{i}({{ c564 = {a} }} = ) {{ return await c564?.(")
				} else {
					format!("function d3617_{i}({{ c564 = {a}, d564 = {b} }} = {{}}) {{ return (c564 ?? 0) + (d564 ?? 1649); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3623_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3623_3623;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2533) + 1;
			let b = (next() % 2195) + 1;
			let programs = [
				format!("async function ag3623_{i}(c570) {{ return (await c570?.d570?.e570) ?? {a}; }}"),
				format!("function* gen3623_{i}(d570) {{ yield d570 ?? {a}; yield {b} * 2095; }}"),
				format!("class S3623_{i} {{ static #d570 = {a}; static {{ this.#d570 += {b}; }} static get() {{ return S3623_{i}.#d570; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3623_{i}({{ c570 = {a} }} = ) {{ return await c570?.(")
				} else {
					format!("function d3623_{i}({{ c570 = {a}, d570 = {b} }} = {{}}) {{ return (c570 ?? 0) + (d570 ?? 1655); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3629_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3629_3629;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2539) + 1;
			let b = (next() % 2201) + 1;
			let programs = [
				format!("async function ag3629_{i}(c576) {{ return (await c576?.d576?.e576) ?? {a}; }}"),
				format!("function* gen3629_{i}(d576) {{ yield d576 ?? {a}; yield {b} * 2101; }}"),
				format!("class S3629_{i} {{ static #d576 = {a}; static {{ this.#d576 += {b}; }} static get() {{ return S3629_{i}.#d576; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3629_{i}({{ c576 = {a} }} = ) {{ return await c576?.(")
				} else {
					format!("function d3629_{i}({{ c576 = {a}, d576 = {b} }} = {{}}) {{ return (c576 ?? 0) + (d576 ?? 1661); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3635_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3635_3635;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2545) + 1;
			let b = (next() % 2207) + 1;
			let programs = [
				format!("async function ag3635_{i}(c582) {{ return (await c582?.d582?.e582) ?? {a}; }}"),
				format!("function* gen3635_{i}(d582) {{ yield d582 ?? {a}; yield {b} * 2107; }}"),
				format!("class S3635_{i} {{ static #d582 = {a}; static {{ this.#d582 += {b}; }} static get() {{ return S3635_{i}.#d582; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3635_{i}({{ c582 = {a} }} = ) {{ return await c582?.(")
				} else {
					format!("function d3635_{i}({{ c582 = {a}, d582 = {b} }} = {{}}) {{ return (c582 ?? 0) + (d582 ?? 1667); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3641_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3641_3641;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2551) + 1;
			let b = (next() % 2213) + 1;
			let programs = [
				format!("async function ag3641_{i}(c588) {{ return (await c588?.d588?.e588) ?? {a}; }}"),
				format!("function* gen3641_{i}(d588) {{ yield d588 ?? {a}; yield {b} * 2113; }}"),
				format!("class S3641_{i} {{ static #d588 = {a}; static {{ this.#d588 += {b}; }} static get() {{ return S3641_{i}.#d588; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3641_{i}({{ c588 = {a} }} = ) {{ return await c588?.(")
				} else {
					format!("function d3641_{i}({{ c588 = {a}, d588 = {b} }} = {{}}) {{ return (c588 ?? 0) + (d588 ?? 1673); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3647_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3647_3647;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2557) + 1;
			let b = (next() % 2219) + 1;
			let programs = [
				format!("async function ag3647_{i}(c594) {{ return (await c594?.d594?.e594) ?? {a}; }}"),
				format!("function* gen3647_{i}(d594) {{ yield d594 ?? {a}; yield {b} * 2119; }}"),
				format!("class S3647_{i} {{ static #d594 = {a}; static {{ this.#d594 += {b}; }} static get() {{ return S3647_{i}.#d594; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3647_{i}({{ c594 = {a} }} = ) {{ return await c594?.(")
				} else {
					format!("function d3647_{i}({{ c594 = {a}, d594 = {b} }} = {{}}) {{ return (c594 ?? 0) + (d594 ?? 1679); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3653_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3653_3653;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2563) + 1;
			let b = (next() % 2225) + 1;
			let programs = [
				format!("async function ag3653_{i}(c600) {{ return (await c600?.d600?.e600) ?? {a}; }}"),
				format!("function* gen3653_{i}(d600) {{ yield d600 ?? {a}; yield {b} * 2125; }}"),
				format!("class S3653_{i} {{ static #d600 = {a}; static {{ this.#d600 += {b}; }} static get() {{ return S3653_{i}.#d600; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3653_{i}({{ c600 = {a} }} = ) {{ return await c600?.(")
				} else {
					format!("function d3653_{i}({{ c600 = {a}, d600 = {b} }} = {{}}) {{ return (c600 ?? 0) + (d600 ?? 1685); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3659_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3659_3659;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2569) + 1;
			let b = (next() % 2231) + 1;
			let programs = [
				format!("async function ag3659_{i}(c602) {{ return (await c602?.d602?.e602) ?? {a}; }}"),
				format!("function* gen3659_{i}(d602) {{ yield d602 ?? {a}; yield {b} * 2127; }}"),
				format!("class S3659_{i} {{ static #d602 = {a}; static {{ this.#d602 += {b}; }} static get() {{ return S3659_{i}.#d602; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3659_{i}({{ c602 = {a} }} = ) {{ return await c602?.(")
				} else {
					format!("function d3659_{i}({{ c602 = {a}, d602 = {b} }} = {{}}) {{ return (c602 ?? 0) + (d602 ?? 1687); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3665_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3665_3665;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2575) + 1;
			let b = (next() % 2237) + 1;
			let programs = [
				format!("async function ag3665_{i}(c604) {{ return (await c604?.d604?.e604) ?? {a}; }}"),
				format!("function* gen3665_{i}(d604) {{ yield d604 ?? {a}; yield {b} * 2129; }}"),
				format!("class S3665_{i} {{ static #d604 = {a}; static {{ this.#d604 += {b}; }} static get() {{ return S3665_{i}.#d604; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3665_{i}({{ c604 = {a} }} = ) {{ return await c604?.(")
				} else {
					format!("function d3665_{i}({{ c604 = {a}, d604 = {b} }} = {{}}) {{ return (c604 ?? 0) + (d604 ?? 1689); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3671_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3671_3671;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2581) + 1;
			let b = (next() % 2243) + 1;
			let programs = [
				format!("async function ag3671_{i}(c606) {{ return (await c606?.d606?.e606) ?? {a}; }}"),
				format!("function* gen3671_{i}(d606) {{ yield d606 ?? {a}; yield {b} * 2131; }}"),
				format!("class S3671_{i} {{ static #d606 = {a}; static {{ this.#d606 += {b}; }} static get() {{ return S3671_{i}.#d606; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3671_{i}({{ c606 = {a} }} = ) {{ return await c606?.(")
				} else {
					format!("function d3671_{i}({{ c606 = {a}, d606 = {b} }} = {{}}) {{ return (c606 ?? 0) + (d606 ?? 1691); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3677_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3677_3677;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2587) + 1;
			let b = (next() % 2249) + 1;
			let programs = [
				format!("async function ag3677_{i}(c608) {{ return (await c608?.d608?.e608) ?? {a}; }}"),
				format!("function* gen3677_{i}(d608) {{ yield d608 ?? {a}; yield {b} * 2133; }}"),
				format!("class S3677_{i} {{ static #d608 = {a}; static {{ this.#d608 += {b}; }} static get() {{ return S3677_{i}.#d608; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3677_{i}({{ c608 = {a} }} = ) {{ return await c608?.(")
				} else {
					format!("function d3677_{i}({{ c608 = {a}, d608 = {b} }} = {{}}) {{ return (c608 ?? 0) + (d608 ?? 1693); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3683_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3683_3683;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2593) + 1;
			let b = (next() % 2255) + 1;
			let programs = [
				format!("async function ag3683_{i}(c610) {{ return (await c610?.d610?.e610) ?? {a}; }}"),
				format!("function* gen3683_{i}(d610) {{ yield d610 ?? {a}; yield {b} * 2135; }}"),
				format!("class S3683_{i} {{ static #d610 = {a}; static {{ this.#d610 += {b}; }} static get() {{ return S3683_{i}.#d610; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3683_{i}({{ c610 = {a} }} = ) {{ return await c610?.(")
				} else {
					format!("function d3683_{i}({{ c610 = {a}, d610 = {b} }} = {{}}) {{ return (c610 ?? 0) + (d610 ?? 1695); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3689_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3689_3689;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2599) + 1;
			let b = (next() % 2261) + 1;
			let programs = [
				format!("async function ag3689_{i}(c612) {{ return (await c612?.d612?.e612) ?? {a}; }}"),
				format!("function* gen3689_{i}(d612) {{ yield d612 ?? {a}; yield {b} * 2137; }}"),
				format!("class S3689_{i} {{ static #d612 = {a}; static {{ this.#d612 += {b}; }} static get() {{ return S3689_{i}.#d612; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3689_{i}({{ c612 = {a} }} = ) {{ return await c612?.(")
				} else {
					format!("function d3689_{i}({{ c612 = {a}, d612 = {b} }} = {{}}) {{ return (c612 ?? 0) + (d612 ?? 1697); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3695_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3695_3695;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2605) + 1;
			let b = (next() % 2267) + 1;
			let programs = [
				format!("async function ag3695_{i}(c614) {{ return (await c614?.d614?.e614) ?? {a}; }}"),
				format!("function* gen3695_{i}(d614) {{ yield d614 ?? {a}; yield {b} * 2139; }}"),
				format!("class S3695_{i} {{ static #d614 = {a}; static {{ this.#d614 += {b}; }} static get() {{ return S3695_{i}.#d614; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3695_{i}({{ c614 = {a} }} = ) {{ return await c614?.(")
				} else {
					format!("function d3695_{i}({{ c614 = {a}, d614 = {b} }} = {{}}) {{ return (c614 ?? 0) + (d614 ?? 1699); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3701_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3701_3701;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2611) + 1;
			let b = (next() % 2273) + 1;
			let programs = [
				format!("async function ag3701_{i}(c616) {{ return (await c616?.d616?.e616) ?? {a}; }}"),
				format!("function* gen3701_{i}(d616) {{ yield d616 ?? {a}; yield {b} * 2141; }}"),
				format!("class S3701_{i} {{ static #d616 = {a}; static {{ this.#d616 += {b}; }} static get() {{ return S3701_{i}.#d616; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3701_{i}({{ c616 = {a} }} = ) {{ return await c616?.(")
				} else {
					format!("function d3701_{i}({{ c616 = {a}, d616 = {b} }} = {{}}) {{ return (c616 ?? 0) + (d616 ?? 1701); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3707_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3707_3707;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2617) + 1;
			let b = (next() % 2279) + 1;
			let programs = [
				format!("async function ag3707_{i}(c618) {{ return (await c618?.d618?.e618) ?? {a}; }}"),
				format!("function* gen3707_{i}(d618) {{ yield d618 ?? {a}; yield {b} * 2143; }}"),
				format!("class S3707_{i} {{ static #d618 = {a}; static {{ this.#d618 += {b}; }} static get() {{ return S3707_{i}.#d618; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3707_{i}({{ c618 = {a} }} = ) {{ return await c618?.(")
				} else {
					format!("function d3707_{i}({{ c618 = {a}, d618 = {b} }} = {{}}) {{ return (c618 ?? 0) + (d618 ?? 1703); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3713_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3713_3713;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2623) + 1;
			let b = (next() % 2285) + 1;
			let programs = [
				format!("async function ag3713_{i}(c620) {{ return (await c620?.d620?.e620) ?? {a}; }}"),
				format!("function* gen3713_{i}(d620) {{ yield d620 ?? {a}; yield {b} * 2145; }}"),
				format!("class S3713_{i} {{ static #d620 = {a}; static {{ this.#d620 += {b}; }} static get() {{ return S3713_{i}.#d620; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3713_{i}({{ c620 = {a} }} = ) {{ return await c620?.(")
				} else {
					format!("function d3713_{i}({{ c620 = {a}, d620 = {b} }} = {{}}) {{ return (c620 ?? 0) + (d620 ?? 1705); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3719_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3719_3719;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2629) + 1;
			let b = (next() % 2291) + 1;
			let programs = [
				format!("async function ag3719_{i}(c622) {{ return (await c622?.d622?.e622) ?? {a}; }}"),
				format!("function* gen3719_{i}(d622) {{ yield d622 ?? {a}; yield {b} * 2147; }}"),
				format!("class S3719_{i} {{ static #d622 = {a}; static {{ this.#d622 += {b}; }} static get() {{ return S3719_{i}.#d622; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3719_{i}({{ c622 = {a} }} = ) {{ return await c622?.(")
				} else {
					format!("function d3719_{i}({{ c622 = {a}, d622 = {b} }} = {{}}) {{ return (c622 ?? 0) + (d622 ?? 1707); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3725_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3725_3725;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2635) + 1;
			let b = (next() % 2297) + 1;
			let programs = [
				format!("async function ag3725_{i}(c624) {{ return (await c624?.d624?.e624) ?? {a}; }}"),
				format!("function* gen3725_{i}(d624) {{ yield d624 ?? {a}; yield {b} * 2149; }}"),
				format!("class S3725_{i} {{ static #d624 = {a}; static {{ this.#d624 += {b}; }} static get() {{ return S3725_{i}.#d624; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3725_{i}({{ c624 = {a} }} = ) {{ return await c624?.(")
				} else {
					format!("function d3725_{i}({{ c624 = {a}, d624 = {b} }} = {{}}) {{ return (c624 ?? 0) + (d624 ?? 1709); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3731_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3731_3731;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2641) + 1;
			let b = (next() % 2303) + 1;
			let programs = [
				format!("async function ag3731_{i}(c626) {{ return (await c626?.d626?.e626) ?? {a}; }}"),
				format!("function* gen3731_{i}(d626) {{ yield d626 ?? {a}; yield {b} * 2151; }}"),
				format!("class S3731_{i} {{ static #d626 = {a}; static {{ this.#d626 += {b}; }} static get() {{ return S3731_{i}.#d626; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3731_{i}({{ c626 = {a} }} = ) {{ return await c626?.(")
				} else {
					format!("function d3731_{i}({{ c626 = {a}, d626 = {b} }} = {{}}) {{ return (c626 ?? 0) + (d626 ?? 1711); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3737_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3737_3737;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2647) + 1;
			let b = (next() % 2309) + 1;
			let programs = [
				format!("async function ag3737_{i}(c628) {{ return (await c628?.d628?.e628) ?? {a}; }}"),
				format!("function* gen3737_{i}(d628) {{ yield d628 ?? {a}; yield {b} * 2153; }}"),
				format!("class S3737_{i} {{ static #d628 = {a}; static {{ this.#d628 += {b}; }} static get() {{ return S3737_{i}.#d628; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3737_{i}({{ c628 = {a} }} = ) {{ return await c628?.(")
				} else {
					format!("function d3737_{i}({{ c628 = {a}, d628 = {b} }} = {{}}) {{ return (c628 ?? 0) + (d628 ?? 1713); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3743_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3743_3743;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2653) + 1;
			let b = (next() % 2315) + 1;
			let programs = [
				format!("async function ag3743_{i}(c630) {{ return (await c630?.d630?.e630) ?? {a}; }}"),
				format!("function* gen3743_{i}(d630) {{ yield d630 ?? {a}; yield {b} * 2155; }}"),
				format!("class S3743_{i} {{ static #d630 = {a}; static {{ this.#d630 += {b}; }} static get() {{ return S3743_{i}.#d630; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3743_{i}({{ c630 = {a} }} = ) {{ return await c630?.(")
				} else {
					format!("function d3743_{i}({{ c630 = {a}, d630 = {b} }} = {{}}) {{ return (c630 ?? 0) + (d630 ?? 1715); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3749_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3749_3749;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2659) + 1;
			let b = (next() % 2321) + 1;
			let programs = [
				format!("async function ag3749_{i}(c632) {{ return (await c632?.d632?.e632) ?? {a}; }}"),
				format!("function* gen3749_{i}(d632) {{ yield d632 ?? {a}; yield {b} * 2157; }}"),
				format!("class S3749_{i} {{ static #d632 = {a}; static {{ this.#d632 += {b}; }} static get() {{ return S3749_{i}.#d632; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3749_{i}({{ c632 = {a} }} = ) {{ return await c632?.(")
				} else {
					format!("function d3749_{i}({{ c632 = {a}, d632 = {b} }} = {{}}) {{ return (c632 ?? 0) + (d632 ?? 1717); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3755_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3755_3755;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2665) + 1;
			let b = (next() % 2327) + 1;
			let programs = [
				format!("async function ag3755_{i}(c634) {{ return (await c634?.d634?.e634) ?? {a}; }}"),
				format!("function* gen3755_{i}(d634) {{ yield d634 ?? {a}; yield {b} * 2159; }}"),
				format!("class S3755_{i} {{ static #d634 = {a}; static {{ this.#d634 += {b}; }} static get() {{ return S3755_{i}.#d634; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3755_{i}({{ c634 = {a} }} = ) {{ return await c634?.(")
				} else {
					format!("function d3755_{i}({{ c634 = {a}, d634 = {b} }} = {{}}) {{ return (c634 ?? 0) + (d634 ?? 1719); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3761_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3761_3761;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2671) + 1;
			let b = (next() % 2333) + 1;
			let programs = [
				format!("async function ag3761_{i}(c636) {{ return (await c636?.d636?.e636) ?? {a}; }}"),
				format!("function* gen3761_{i}(d636) {{ yield d636 ?? {a}; yield {b} * 2161; }}"),
				format!("class S3761_{i} {{ static #d636 = {a}; static {{ this.#d636 += {b}; }} static get() {{ return S3761_{i}.#d636; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3761_{i}({{ c636 = {a} }} = ) {{ return await c636?.(")
				} else {
					format!("function d3761_{i}({{ c636 = {a}, d636 = {b} }} = {{}}) {{ return (c636 ?? 0) + (d636 ?? 1721); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3767_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3767_3767;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2677) + 1;
			let b = (next() % 2339) + 1;
			let programs = [
				format!("async function ag3767_{i}(c638) {{ return (await c638?.d638?.e638) ?? {a}; }}"),
				format!("function* gen3767_{i}(d638) {{ yield d638 ?? {a}; yield {b} * 2163; }}"),
				format!("class S3767_{i} {{ static #d638 = {a}; static {{ this.#d638 += {b}; }} static get() {{ return S3767_{i}.#d638; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3767_{i}({{ c638 = {a} }} = ) {{ return await c638?.(")
				} else {
					format!("function d3767_{i}({{ c638 = {a}, d638 = {b} }} = {{}}) {{ return (c638 ?? 0) + (d638 ?? 1723); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3773_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3773_3773;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2683) + 1;
			let b = (next() % 2345) + 1;
			let programs = [
				format!("async function ag3773_{i}(c640) {{ return (await c640?.d640?.e640) ?? {a}; }}"),
				format!("function* gen3773_{i}(d640) {{ yield d640 ?? {a}; yield {b} * 2165; }}"),
				format!("class S3773_{i} {{ static #d640 = {a}; static {{ this.#d640 += {b}; }} static get() {{ return S3773_{i}.#d640; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3773_{i}({{ c640 = {a} }} = ) {{ return await c640?.(")
				} else {
					format!("function d3773_{i}({{ c640 = {a}, d640 = {b} }} = {{}}) {{ return (c640 ?? 0) + (d640 ?? 1725); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3779_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3779_3779;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2689) + 1;
			let b = (next() % 2351) + 1;
			let programs = [
				format!("async function ag3779_{i}(c642) {{ return (await c642?.d642?.e642) ?? {a}; }}"),
				format!("function* gen3779_{i}(d642) {{ yield d642 ?? {a}; yield {b} * 2167; }}"),
				format!("class S3779_{i} {{ static #d642 = {a}; static {{ this.#d642 += {b}; }} static get() {{ return S3779_{i}.#d642; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3779_{i}({{ c642 = {a} }} = ) {{ return await c642?.(")
				} else {
					format!("function d3779_{i}({{ c642 = {a}, d642 = {b} }} = {{}}) {{ return (c642 ?? 0) + (d642 ?? 1727); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3785_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3785_3785;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2695) + 1;
			let b = (next() % 2357) + 1;
			let programs = [
				format!("async function ag3785_{i}(c644) {{ return (await c644?.d644?.e644) ?? {a}; }}"),
				format!("function* gen3785_{i}(d644) {{ yield d644 ?? {a}; yield {b} * 2169; }}"),
				format!("class S3785_{i} {{ static #d644 = {a}; static {{ this.#d644 += {b}; }} static get() {{ return S3785_{i}.#d644; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3785_{i}({{ c644 = {a} }} = ) {{ return await c644?.(")
				} else {
					format!("function d3785_{i}({{ c644 = {a}, d644 = {b} }} = {{}}) {{ return (c644 ?? 0) + (d644 ?? 1729); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3791_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3791_3791;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2701) + 1;
			let b = (next() % 2363) + 1;
			let programs = [
				format!("async function ag3791_{i}(c646) {{ return (await c646?.d646?.e646) ?? {a}; }}"),
				format!("function* gen3791_{i}(d646) {{ yield d646 ?? {a}; yield {b} * 2171; }}"),
				format!("class S3791_{i} {{ static #d646 = {a}; static {{ this.#d646 += {b}; }} static get() {{ return S3791_{i}.#d646; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3791_{i}({{ c646 = {a} }} = ) {{ return await c646?.(")
				} else {
					format!("function d3791_{i}({{ c646 = {a}, d646 = {b} }} = {{}}) {{ return (c646 ?? 0) + (d646 ?? 1731); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3797_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3797_3797;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2707) + 1;
			let b = (next() % 2369) + 1;
			let programs = [
				format!("async function ag3797_{i}(c648) {{ return (await c648?.d648?.e648) ?? {a}; }}"),
				format!("function* gen3797_{i}(d648) {{ yield d648 ?? {a}; yield {b} * 2173; }}"),
				format!("class S3797_{i} {{ static #d648 = {a}; static {{ this.#d648 += {b}; }} static get() {{ return S3797_{i}.#d648; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3797_{i}({{ c648 = {a} }} = ) {{ return await c648?.(")
				} else {
					format!("function d3797_{i}({{ c648 = {a}, d648 = {b} }} = {{}}) {{ return (c648 ?? 0) + (d648 ?? 1733); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3803_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3803_3803;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2713) + 1;
			let b = (next() % 2375) + 1;
			let programs = [
				format!("async function ag3803_{i}(c650) {{ return (await c650?.d650?.e650) ?? {a}; }}"),
				format!("function* gen3803_{i}(d650) {{ yield d650 ?? {a}; yield {b} * 2175; }}"),
				format!("class S3803_{i} {{ static #d650 = {a}; static {{ this.#d650 += {b}; }} static get() {{ return S3803_{i}.#d650; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3803_{i}({{ c650 = {a} }} = ) {{ return await c650?.(")
				} else {
					format!("function d3803_{i}({{ c650 = {a}, d650 = {b} }} = {{}}) {{ return (c650 ?? 0) + (d650 ?? 1735); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3809_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3809_3809;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2719) + 1;
			let b = (next() % 2381) + 1;
			let programs = [
				format!("async function ag3809_{i}(c652) {{ return (await c652?.d652?.e652) ?? {a}; }}"),
				format!("function* gen3809_{i}(d652) {{ yield d652 ?? {a}; yield {b} * 2177; }}"),
				format!("class S3809_{i} {{ static #d652 = {a}; static {{ this.#d652 += {b}; }} static get() {{ return S3809_{i}.#d652; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3809_{i}({{ c652 = {a} }} = ) {{ return await c652?.(")
				} else {
					format!("function d3809_{i}({{ c652 = {a}, d652 = {b} }} = {{}}) {{ return (c652 ?? 0) + (d652 ?? 1737); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3815_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3815_3815;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2725) + 1;
			let b = (next() % 2387) + 1;
			let programs = [
				format!("async function ag3815_{i}(c654) {{ return (await c654?.d654?.e654) ?? {a}; }}"),
				format!("function* gen3815_{i}(d654) {{ yield d654 ?? {a}; yield {b} * 2179; }}"),
				format!("class S3815_{i} {{ static #d654 = {a}; static {{ this.#d654 += {b}; }} static get() {{ return S3815_{i}.#d654; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3815_{i}({{ c654 = {a} }} = ) {{ return await c654?.(")
				} else {
					format!("function d3815_{i}({{ c654 = {a}, d654 = {b} }} = {{}}) {{ return (c654 ?? 0) + (d654 ?? 1739); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3821_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3821_3821;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3821_{i}(c656) {{ return (await c656?.d656?.e656) ?? {a}; }}"),
				format!("function* gen3821_{i}(d656) {{ yield d656 ?? {a}; yield {b} * 2181; }}"),
				format!("class S3821_{i} {{ static #d656 = {a}; static {{ this.#d656 += {b}; }} static get() {{ return S3821_{i}.#d656; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3821_{i}({{ c656 = {a} }} = ) {{ return await c656?.(")
				} else {
					format!("function d3821_{i}({{ c656 = {a}, d656 = {b} }} = {{}}) {{ return (c656 ?? 0) + (d656 ?? 1741); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3827_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3827_3827;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3827_{i}(c657) {{ return (await c657?.d657?.e657) ?? {a}; }}"),
				format!("function* gen3827_{i}(d657) {{ yield d657 ?? {a}; yield {b} * 2182; }}"),
				format!("class S3827_{i} {{ static #d657 = {a}; static {{ this.#d657 += {b}; }} static get() {{ return S3827_{i}.#d657; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3827_{i}({{ c657 = {a} }} = ) {{ return await c657?.(")
				} else {
					format!("function d3827_{i}({{ c657 = {a}, d657 = {b} }} = {{}}) {{ return (c657 ?? 0) + (d657 ?? 1742); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3833_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3833_3833;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3833_{i}(c658) {{ return (await c658?.d658?.e658) ?? {a}; }}"),
				format!("function* gen3833_{i}(d658) {{ yield d658 ?? {a}; yield {b} * 2183; }}"),
				format!("class S3833_{i} {{ static #d658 = {a}; static {{ this.#d658 += {b}; }} static get() {{ return S3833_{i}.#d658; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3833_{i}({{ c658 = {a} }} = ) {{ return await c658?.(")
				} else {
					format!("function d3833_{i}({{ c658 = {a}, d658 = {b} }} = {{}}) {{ return (c658 ?? 0) + (d658 ?? 1743); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3839_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3839_3839;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3839_{i}(c659) {{ return (await c659?.d659?.e659) ?? {a}; }}"),
				format!("function* gen3839_{i}(d659) {{ yield d659 ?? {a}; yield {b} * 2184; }}"),
				format!("class S3839_{i} {{ static #d659 = {a}; static {{ this.#d659 += {b}; }} static get() {{ return S3839_{i}.#d659; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3839_{i}({{ c659 = {a} }} = ) {{ return await c659?.(")
				} else {
					format!("function d3839_{i}({{ c659 = {a}, d659 = {b} }} = {{}}) {{ return (c659 ?? 0) + (d659 ?? 1744); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3845_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3845_3845;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3845_{i}(c660) {{ return (await c660?.d660?.e660) ?? {a}; }}"),
				format!("function* gen3845_{i}(d660) {{ yield d660 ?? {a}; yield {b} * 2185; }}"),
				format!("class S3845_{i} {{ static #d660 = {a}; static {{ this.#d660 += {b}; }} static get() {{ return S3845_{i}.#d660; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3845_{i}({{ c660 = {a} }} = ) {{ return await c660?.(")
				} else {
					format!("function d3845_{i}({{ c660 = {a}, d660 = {b} }} = {{}}) {{ return (c660 ?? 0) + (d660 ?? 1745); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3851_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3851_3851;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3851_{i}(c661) {{ return (await c661?.d661?.e661) ?? {a}; }}"),
				format!("function* gen3851_{i}(d661) {{ yield d661 ?? {a}; yield {b} * 2186; }}"),
				format!("class S3851_{i} {{ static #d661 = {a}; static {{ this.#d661 += {b}; }} static get() {{ return S3851_{i}.#d661; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3851_{i}({{ c661 = {a} }} = ) {{ return await c661?.(")
				} else {
					format!("function d3851_{i}({{ c661 = {a}, d661 = {b} }} = {{}}) {{ return (c661 ?? 0) + (d661 ?? 1746); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3857_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3857_3857;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3857_{i}(c662) {{ return (await c662?.d662?.e662) ?? {a}; }}"),
				format!("function* gen3857_{i}(d662) {{ yield d662 ?? {a}; yield {b} * 2187; }}"),
				format!("class S3857_{i} {{ static #d662 = {a}; static {{ this.#d662 += {b}; }} static get() {{ return S3857_{i}.#d662; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3857_{i}({{ c662 = {a} }} = ) {{ return await c662?.(")
				} else {
					format!("function d3857_{i}({{ c662 = {a}, d662 = {b} }} = {{}}) {{ return (c662 ?? 0) + (d662 ?? 1747); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3863_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3863_3863;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3863_{i}(c663) {{ return (await c663?.d663?.e663) ?? {a}; }}"),
				format!("function* gen3863_{i}(d663) {{ yield d663 ?? {a}; yield {b} * 2188; }}"),
				format!("class S3863_{i} {{ static #d663 = {a}; static {{ this.#d663 += {b}; }} static get() {{ return S3863_{i}.#d663; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3863_{i}({{ c663 = {a} }} = ) {{ return await c663?.(")
				} else {
					format!("function d3863_{i}({{ c663 = {a}, d663 = {b} }} = {{}}) {{ return (c663 ?? 0) + (d663 ?? 1748); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3869_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3869_3869;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3869_{i}(c664) {{ return (await c664?.d664?.e664) ?? {a}; }}"),
				format!("function* gen3869_{i}(d664) {{ yield d664 ?? {a}; yield {b} * 2189; }}"),
				format!("class S3869_{i} {{ static #d664 = {a}; static {{ this.#d664 += {b}; }} static get() {{ return S3869_{i}.#d664; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3869_{i}({{ c664 = {a} }} = ) {{ return await c664?.(")
				} else {
					format!("function d3869_{i}({{ c664 = {a}, d664 = {b} }} = {{}}) {{ return (c664 ?? 0) + (d664 ?? 1749); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3875_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3875_3875;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3875_{i}(c665) {{ return (await c665?.d665?.e665) ?? {a}; }}"),
				format!("function* gen3875_{i}(d665) {{ yield d665 ?? {a}; yield {b} * 2190; }}"),
				format!("class S3875_{i} {{ static #d665 = {a}; static {{ this.#d665 += {b}; }} static get() {{ return S3875_{i}.#d665; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3875_{i}({{ c665 = {a} }} = ) {{ return await c665?.(")
				} else {
					format!("function d3875_{i}({{ c665 = {a}, d665 = {b} }} = {{}}) {{ return (c665 ?? 0) + (d665 ?? 1750); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3881_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3881_3881;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3881_{i}(c666) {{ return (await c666?.d666?.e666) ?? {a}; }}"),
				format!("function* gen3881_{i}(d666) {{ yield d666 ?? {a}; yield {b} * 2191; }}"),
				format!("class S3881_{i} {{ static #d666 = {a}; static {{ this.#d666 += {b}; }} static get() {{ return S3881_{i}.#d666; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3881_{i}({{ c666 = {a} }} = ) {{ return await c666?.(")
				} else {
					format!("function d3881_{i}({{ c666 = {a}, d666 = {b} }} = {{}}) {{ return (c666 ?? 0) + (d666 ?? 1751); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3887_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3887_3887;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3887_{i}(c667) {{ return (await c667?.d667?.e667) ?? {a}; }}"),
				format!("function* gen3887_{i}(d667) {{ yield d667 ?? {a}; yield {b} * 2192; }}"),
				format!("class S3887_{i} {{ static #d667 = {a}; static {{ this.#d667 += {b}; }} static get() {{ return S3887_{i}.#d667; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3887_{i}({{ c667 = {a} }} = ) {{ return await c667?.(")
				} else {
					format!("function d3887_{i}({{ c667 = {a}, d667 = {b} }} = {{}}) {{ return (c667 ?? 0) + (d667 ?? 1752); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3893_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3893_3893;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3893_{i}(c668) {{ return (await c668?.d668?.e668) ?? {a}; }}"),
				format!("function* gen3893_{i}(d668) {{ yield d668 ?? {a}; yield {b} * 2193; }}"),
				format!("class S3893_{i} {{ static #d668 = {a}; static {{ this.#d668 += {b}; }} static get() {{ return S3893_{i}.#d668; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3893_{i}({{ c668 = {a} }} = ) {{ return await c668?.(")
				} else {
					format!("function d3893_{i}({{ c668 = {a}, d668 = {b} }} = {{}}) {{ return (c668 ?? 0) + (d668 ?? 1753); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3899_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3899_3899;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3899_{i}(c669) {{ return (await c669?.d669?.e669) ?? {a}; }}"),
				format!("function* gen3899_{i}(d669) {{ yield d669 ?? {a}; yield {b} * 2194; }}"),
				format!("class S3899_{i} {{ static #d669 = {a}; static {{ this.#d669 += {b}; }} static get() {{ return S3899_{i}.#d669; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3899_{i}({{ c669 = {a} }} = ) {{ return await c669?.(")
				} else {
					format!("function d3899_{i}({{ c669 = {a}, d669 = {b} }} = {{}}) {{ return (c669 ?? 0) + (d669 ?? 1754); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3905_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3905_3905;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3905_{i}(c670) {{ return (await c670?.d670?.e670) ?? {a}; }}"),
				format!("function* gen3905_{i}(d670) {{ yield d670 ?? {a}; yield {b} * 2195; }}"),
				format!("class S3905_{i} {{ static #d670 = {a}; static {{ this.#d670 += {b}; }} static get() {{ return S3905_{i}.#d670; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3905_{i}({{ c670 = {a} }} = ) {{ return await c670?.(")
				} else {
					format!("function d3905_{i}({{ c670 = {a}, d670 = {b} }} = {{}}) {{ return (c670 ?? 0) + (d670 ?? 1755); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3911_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3911_3911;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3911_{i}(c671) {{ return (await c671?.d671?.e671) ?? {a}; }}"),
				format!("function* gen3911_{i}(d671) {{ yield d671 ?? {a}; yield {b} * 2196; }}"),
				format!("class S3911_{i} {{ static #d671 = {a}; static {{ this.#d671 += {b}; }} static get() {{ return S3911_{i}.#d671; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3911_{i}({{ c671 = {a} }} = ) {{ return await c671?.(")
				} else {
					format!("function d3911_{i}({{ c671 = {a}, d671 = {b} }} = {{}}) {{ return (c671 ?? 0) + (d671 ?? 1756); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3917_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3917_3917;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3917_{i}(c672) {{ return (await c672?.d672?.e672) ?? {a}; }}"),
				format!("function* gen3917_{i}(d672) {{ yield d672 ?? {a}; yield {b} * 2197; }}"),
				format!("class S3917_{i} {{ static #d672 = {a}; static {{ this.#d672 += {b}; }} static get() {{ return S3917_{i}.#d672; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3917_{i}({{ c672 = {a} }} = ) {{ return await c672?.(")
				} else {
					format!("function d3917_{i}({{ c672 = {a}, d672 = {b} }} = {{}}) {{ return (c672 ?? 0) + (d672 ?? 1757); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3923_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3923_3923;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3923_{i}(c673) {{ return (await c673?.d673?.e673) ?? {a}; }}"),
				format!("function* gen3923_{i}(d673) {{ yield d673 ?? {a}; yield {b} * 2198; }}"),
				format!("class S3923_{i} {{ static #d673 = {a}; static {{ this.#d673 += {b}; }} static get() {{ return S3923_{i}.#d673; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3923_{i}({{ c673 = {a} }} = ) {{ return await c673?.(")
				} else {
					format!("function d3923_{i}({{ c673 = {a}, d673 = {b} }} = {{}}) {{ return (c673 ?? 0) + (d673 ?? 1758); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3929_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3929_3929;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3929_{i}(c674) {{ return (await c674?.d674?.e674) ?? {a}; }}"),
				format!("function* gen3929_{i}(d674) {{ yield d674 ?? {a}; yield {b} * 2199; }}"),
				format!("class S3929_{i} {{ static #d674 = {a}; static {{ this.#d674 += {b}; }} static get() {{ return S3929_{i}.#d674; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3929_{i}({{ c674 = {a} }} = ) {{ return await c674?.(")
				} else {
					format!("function d3929_{i}({{ c674 = {a}, d674 = {b} }} = {{}}) {{ return (c674 ?? 0) + (d674 ?? 1759); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3935_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3935_3935;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3935_{i}(c675) {{ return (await c675?.d675?.e675) ?? {a}; }}"),
				format!("function* gen3935_{i}(d675) {{ yield d675 ?? {a}; yield {b} * 2200; }}"),
				format!("class S3935_{i} {{ static #d675 = {a}; static {{ this.#d675 += {b}; }} static get() {{ return S3935_{i}.#d675; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3935_{i}({{ c675 = {a} }} = ) {{ return await c675?.(")
				} else {
					format!("function d3935_{i}({{ c675 = {a}, d675 = {b} }} = {{}}) {{ return (c675 ?? 0) + (d675 ?? 1760); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3941_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3941_3941;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3941_{i}(c676) {{ return (await c676?.d676?.e676) ?? {a}; }}"),
				format!("function* gen3941_{i}(d676) {{ yield d676 ?? {a}; yield {b} * 2201; }}"),
				format!("class S3941_{i} {{ static #d676 = {a}; static {{ this.#d676 += {b}; }} static get() {{ return S3941_{i}.#d676; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3941_{i}({{ c676 = {a} }} = ) {{ return await c676?.(")
				} else {
					format!("function d3941_{i}({{ c676 = {a}, d676 = {b} }} = {{}}) {{ return (c676 ?? 0) + (d676 ?? 1761); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3947_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3947_3947;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3947_{i}(c677) {{ return (await c677?.d677?.e677) ?? {a}; }}"),
				format!("function* gen3947_{i}(d677) {{ yield d677 ?? {a}; yield {b} * 2202; }}"),
				format!("class S3947_{i} {{ static #d677 = {a}; static {{ this.#d677 += {b}; }} static get() {{ return S3947_{i}.#d677; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3947_{i}({{ c677 = {a} }} = ) {{ return await c677?.(")
				} else {
					format!("function d3947_{i}({{ c677 = {a}, d677 = {b} }} = {{}}) {{ return (c677 ?? 0) + (d677 ?? 1762); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3953_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3953_3953;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3953_{i}(c678) {{ return (await c678?.d678?.e678) ?? {a}; }}"),
				format!("function* gen3953_{i}(d678) {{ yield d678 ?? {a}; yield {b} * 2203; }}"),
				format!("class S3953_{i} {{ static #d678 = {a}; static {{ this.#d678 += {b}; }} static get() {{ return S3953_{i}.#d678; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3953_{i}({{ c678 = {a} }} = ) {{ return await c678?.(")
				} else {
					format!("function d3953_{i}({{ c678 = {a}, d678 = {b} }} = {{}}) {{ return (c678 ?? 0) + (d678 ?? 1763); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3959_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3959_3959;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3959_{i}(c679) {{ return (await c679?.d679?.e679) ?? {a}; }}"),
				format!("function* gen3959_{i}(d679) {{ yield d679 ?? {a}; yield {b} * 2204; }}"),
				format!("class S3959_{i} {{ static #d679 = {a}; static {{ this.#d679 += {b}; }} static get() {{ return S3959_{i}.#d679; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3959_{i}({{ c679 = {a} }} = ) {{ return await c679?.(")
				} else {
					format!("function d3959_{i}({{ c679 = {a}, d679 = {b} }} = {{}}) {{ return (c679 ?? 0) + (d679 ?? 1764); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3965_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3965_3965;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3965_{i}(c680) {{ return (await c680?.d680?.e680) ?? {a}; }}"),
				format!("function* gen3965_{i}(d680) {{ yield d680 ?? {a}; yield {b} * 2205; }}"),
				format!("class S3965_{i} {{ static #d680 = {a}; static {{ this.#d680 += {b}; }} static get() {{ return S3965_{i}.#d680; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3965_{i}({{ c680 = {a} }} = ) {{ return await c680?.(")
				} else {
					format!("function d3965_{i}({{ c680 = {a}, d680 = {b} }} = {{}}) {{ return (c680 ?? 0) + (d680 ?? 1765); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3971_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3971_3971;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3971_{i}(c681) {{ return (await c681?.d681?.e681) ?? {a}; }}"),
				format!("function* gen3971_{i}(d681) {{ yield d681 ?? {a}; yield {b} * 2206; }}"),
				format!("class S3971_{i} {{ static #d681 = {a}; static {{ this.#d681 += {b}; }} static get() {{ return S3971_{i}.#d681; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3971_{i}({{ c681 = {a} }} = ) {{ return await c681?.(")
				} else {
					format!("function d3971_{i}({{ c681 = {a}, d681 = {b} }} = {{}}) {{ return (c681 ?? 0) + (d681 ?? 1766); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3977_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3977_3977;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3977_{i}(c682) {{ return (await c682?.d682?.e682) ?? {a}; }}"),
				format!("function* gen3977_{i}(d682) {{ yield d682 ?? {a}; yield {b} * 2207; }}"),
				format!("class S3977_{i} {{ static #d682 = {a}; static {{ this.#d682 += {b}; }} static get() {{ return S3977_{i}.#d682; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3977_{i}({{ c682 = {a} }} = ) {{ return await c682?.(")
				} else {
					format!("function d3977_{i}({{ c682 = {a}, d682 = {b} }} = {{}}) {{ return (c682 ?? 0) + (d682 ?? 1767); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}

	#[test]
	fn deterministic_200_wave3983_async_gen_optchain_nullish_destr_static_err_fuzz() {
		let mut state: u32 = 0x3983_3983;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut total = 0usize;
		let mut lowered = 0usize;
		for i in 0..50 {
			let a = (next() % 2731) + 1;
			let b = (next() % 2393) + 1;
			let programs = [
				format!("async function ag3983_{i}(c683) {{ return (await c683?.d683?.e683) ?? {a}; }}"),
				format!("function* gen3983_{i}(d683) {{ yield d683 ?? {a}; yield {b} * 2208; }}"),
				format!("class S3983_{i} {{ static #d683 = {a}; static {{ this.#d683 += {b}; }} static get() {{ return S3983_{i}.#d683; }} }}"),
				if i % 4 == 0 {
					format!("async function bad3983_{i}({{ c683 = {a} }} = ) {{ return await c683?.(")
				} else {
					format!("function d3983_{i}({{ c683 = {a}, d683 = {b} }} = {{}}) {{ return (c683 ?? 0) + (d683 ?? 1768); }}")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				match lower_compartment_script(src, (i & 1) != 0) {
					LowerResult::Lowered(out) => {
						assert!(!out.is_empty(), "empty output for {i}_{idx}: {src}");
						lowered += 1;
					}
					LowerResult::Bailout(reason) => {
						assert!(!reason.is_empty(), "empty bail reason for {i}_{idx}: {src}");
					}
				}
				total += 1;
			}
		}
		assert_eq!(total, 200);
		assert!(lowered >= 100, "expected >= 100/200 lowered, got {lowered}/200");
	}
}
