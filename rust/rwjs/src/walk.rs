//! The walk: every rewrite of src/rewriteJS.ts as text edits at the spans of
//! oxc's tree. Nothing is printed from the tree. A rewritten node keeps its
//! operands where they stand and has the text between them replaced
//! (`o[k]` to `$s$j.get2(o, k, "o[k]")` is a wrap opening at `o`, `[`
//! replaced by `, ` and `]` by the rest), so an operand is rewritten in
//! place by the same walk; a part that has to move or to stand twice (a
//! direct eval's arguments, a hoisted parameter pattern) is rendered on its
//! own and becomes the text of an edit.
//!
//! The JavaScript rewriter decides from a node and its parent; here the
//! parent decides for its operands (a call looks at its callee, an
//! assignment at its target), which is the same table read the other way.
//! What it leaves unvisited (`result()` not given) is walked for the
//! function marks alone, as its tree keeps those nodes as they were.

use edits::{Edit, Piece, Span as EditSpan, apply_range};
use oxc::ast::AstKind;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::span::{GetSpan, Span};
use oxc::syntax::scope::ScopeFlags;

use crate::early::{Checker, Mode, Verdict};
use crate::pattern;
use oxc::allocator::Allocator;
use crate::rewrite::{Decline, Options, ROUTE_IMPORT, Route, js_whitespace};
use crate::shape::{
	Mem, Shapes, Spec, bindings_named, bound_names, in_optional_chain, index_write, inner_span,
	is_literal, iterates, post_message, pure, pure_arguments, refers_to, spreads_plain,
	spec_text, push_spec_text, unparen,
};
use crate::source::{Utf16Offsets, function_mark, push_quoted, quote, quote_wrapped, source_key};
use std::fmt::Write as _;

fn push_usize(out: &mut String, mut n: usize) {
	if n == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	while n > 0 {
		i -= 1;
		buf[i] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
}

/// What a node's place says about it, handed from the parent to the next
/// expression visited
#[derive(Clone, Copy, Default)]
struct Cx {
	/// a callee or a template's tag: a literal index is no window read there
	no_index: bool,
	/// the chain goes on past this node (it is the object of a member or
	/// the callee of a call)
	continues: bool,
	/// what `new` constructs, or the object of a member of it: a call
	/// written there would take the `new` for itself (`new top.A()` is not
	/// `new $s$j.get(top, "top").A()`), so it goes in parentheses
	new_callee: bool,
	/// a template's tag: it is called with its own `this`
	tag: bool,
}

/// where a `var` declaration stands, for `var location`
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum VarPlace {
	#[default]
	Statement,
	/// the head of a `for (... in/of ...)`
	Loop,
	/// the initialiser of a `for (;;)`
	ForInit,
}

/// What the access API is handed for `super.x` or `super[k]`
enum SuperKey<'b, 'a> {
	/// a name it does not answer for: the member stays as written
	Leave,
	/// a name it answers for (`super.top`, `super["location"]`)
	Named(&'b str),
	/// a key known only when it runs (`super[k]`)
	Computed(&'b Expression<'a>),
}

/// A rewritten node being written: the text waiting to replace whatever
/// stands between the last operand and the next
struct Seq {
	node: Span,
	cursor: u32,
	pending: String,
}

pub struct Walker<'a, 'c, 'h> {
	src: &'a str,
	options: &'c Options<'c>,
	shapes: Shapes<'c>,
	offsets: &'c Utf16Offsets,
	route: &'c mut Route<'h>,
	edits: Vec<Edit>,
	/// whether the node the JavaScript rewriter has as the parent of what
	/// is visited next is an expression by its type's name (it puts a
	/// partial in parentheses then), innermost last
	parents: Vec<bool>,
	/// false inside what the JavaScript rewriter does not visit: only the
	/// function marks are written there
	rewriting: bool,
	/// functions, arrows and static blocks around: a `var` in one is local
	functions: u32,
	cx: Cx,
	/// the node just visited is one whose parent link must become optional
	chain_out: bool,
	var_place: VarPlace,
	/// the assignments a `for (var location of ...)` head leaves for its body
	loop_assignments: String,
	/// the function that is a method's value: marked as the method
	method_value: Option<Span>,
	/// the start of the expression statement being walked when it stands in
	/// a statement list: a replacement that opens a parenthesis there must
	/// not join the statement before it
	statement_start: Option<u32>,
	/// the statement start a helper call was written at (`head`)
	headed: std::cell::Cell<Option<u32>>,
	/// the expression whose value nothing reads: an expression statement's
	discarded: Option<Span>,
	marks: u32,
	key: Option<String>,
	declined: Option<Decline>,
	/// the early-error check, which this walk drives (src/early.rs): one
	/// walk for the rewrite and the check
	early: Checker<'a, 'a>,
	/// the function visited next is a method's value: whether it may call
	/// `super` (a derived class's constructor), for the check
	pending_method: Option<(Span, bool)>,
	/// the value of the setter being walked: it takes one parameter and no
	/// rest (`slot_parameters` cannot add one)
	setter_value: Option<Span>,
	/// what a pattern that is no plain one is parsed in (src/pattern.rs)
	allocator: &'c Allocator,
	/// a regular expression's pattern does not compile: the parser's error
	bad_pattern: bool,
	/// whether something may rebind a function's `arguments` (src/args.rs),
	/// by the function's start: asked of the function's part of the tree the
	/// first time a read of `arguments` by a computed key in it needs it
	/// (most scripts have none, and most functions)
	rebound: std::collections::HashMap<u32, bool>,
	/// for each function, field initializer and static block around (not
	/// arrows), innermost last: the function, None where `arguments` is no
	/// arguments object of its own
	own_arguments: Vec<Option<&'a Function<'a>>>,
	/// depth of lexical scopes that bind `require` (only tracked when `passes.cjs` is true)
	require_shadowed: u32,
}

fn binding_pattern_binds(pat: &BindingPattern<'_>, name: &str) -> bool {
	let mut sites = Vec::new();
	bindings_named(pat, name, false, &mut sites);
	!sites.is_empty()
}

fn params_bind(params: &FormalParameters<'_>, name: &str) -> bool {
	params.items.iter().any(|item| binding_pattern_binds(&item.pattern, name))
		|| params
			.rest
			.as_ref()
			.is_some_and(|rest| binding_pattern_binds(&rest.rest.argument, name))
}

fn var_decl_binds(decl: &VariableDeclaration<'_>, name: &str) -> bool {
	decl.declarations.iter().any(|d| binding_pattern_binds(&d.id, name))
}

fn import_decl_binds(decl: &ImportDeclaration<'_>, name: &str) -> bool {
	decl.specifiers.as_ref().is_some_and(|specs| {
		specs.iter().any(|spec| match spec {
			ImportDeclarationSpecifier::ImportSpecifier(s) => s.local.name == name,
			ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => s.local.name == name,
			ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => s.local.name == name,
		})
	})
}

fn stmt_binds_lexical(stmt: &Statement<'_>, name: &str) -> bool {
	match stmt {
		Statement::VariableDeclaration(d) => var_decl_binds(d, name),
		Statement::FunctionDeclaration(f) => f.id.as_ref().is_some_and(|id| id.name == name),
		Statement::ClassDeclaration(c) => c.id.as_ref().is_some_and(|id| id.name == name),
		Statement::ImportDeclaration(i) => import_decl_binds(i, name),
		Statement::ExportDeclaration(e) => match &e.declaration {
			Declaration::VariableDeclaration(d) => var_decl_binds(d, name),
			Declaration::FunctionDeclaration(f) => f.id.as_ref().is_some_and(|id| id.name == name),
			Declaration::ClassDeclaration(c) => c.id.as_ref().is_some_and(|id| id.name == name),
			_ => false,
		},
		Statement::ExportDefaultDeclaration(e) => match &e.declaration {
			ExportDefaultDeclarationKind::FunctionDeclaration(f) => {
				f.id.as_ref().is_some_and(|id| id.name == name)
			}
			ExportDefaultDeclarationKind::ClassDeclaration(c) => {
				c.id.as_ref().is_some_and(|id| id.name == name)
			}
			_ => false,
		},
		_ => false,
	}
}

/// Whether `stmts` contains any hoisted `var` declaration binding `name`
/// without crossing into nested functions or classes.
fn stmts_bind_var(stmts: &[Statement<'_>], name: &str) -> bool {
	fn check_stmt(stmt: &Statement<'_>, name: &str) -> bool {
		match stmt {
			Statement::VariableDeclaration(d) if d.kind.is_var() => var_decl_binds(d, name),
			Statement::BlockStatement(b) => b.body.iter().any(|s| check_stmt(s, name)),
			Statement::IfStatement(i) => {
				check_stmt(&i.consequent, name)
					|| i.alternate.as_ref().is_some_and(|s| check_stmt(s, name))
			}
			Statement::WhileStatement(w) => check_stmt(&w.body, name),
			Statement::DoWhileStatement(d) => check_stmt(&d.body, name),
			Statement::ForStatement(f) => {
				matches!(&f.init, Some(ForStatementInit::VariableDeclaration(d)) if d.kind.is_var() && var_decl_binds(d, name))
					|| check_stmt(&f.body, name)
			}
			Statement::ForInStatement(f) => {
				matches!(&f.left, ForStatementLeft::VariableDeclaration(d) if d.kind.is_var() && var_decl_binds(d, name))
					|| check_stmt(&f.body, name)
			}
			Statement::ForOfStatement(f) => {
				matches!(&f.left, ForStatementLeft::VariableDeclaration(d) if d.kind.is_var() && var_decl_binds(d, name))
					|| check_stmt(&f.body, name)
			}
			Statement::LabeledStatement(l) => check_stmt(&l.body, name),
			Statement::WithStatement(w) => check_stmt(&w.body, name),
			Statement::SwitchStatement(s) => {
				s.cases.iter().any(|c| c.consequent.iter().any(|st| check_stmt(st, name)))
			}
			Statement::TryStatement(t) => {
				t.block.body.iter().any(|s| check_stmt(s, name))
					|| t.handler
						.as_ref()
						.is_some_and(|h| h.body.body.iter().any(|s| check_stmt(s, name)))
					|| t.finalizer
						.as_ref()
						.is_some_and(|f| f.body.iter().any(|s| check_stmt(s, name)))
			}
			_ => false,
		}
	}
	stmts.iter().any(|s| check_stmt(s, name))
}

fn espan(span: Span) -> EditSpan {
	EditSpan::new(span.start, span.end)
}

fn text(text: String) -> Vec<Piece> {
	if text.is_empty() { Vec::new() } else { vec![Piece::Text(text)] }
}

/// `arguments` (the name as it is read, not a member of anything)
fn is_arguments(e: &Expression) -> bool {
	matches!(unparen(e), Expression::Identifier(id) if id.name == "arguments")
}

fn ident_byte(byte: u8) -> bool {
	byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || byte >= 0x80
}

impl<'a, 'c, 'h> Walker<'a, 'c, 'h> {
	/// `src` is the script's text, `parsed` the text the tree was parsed
	/// from: the same, or a copy with the same positions (src/rewrite.rs
	/// parse_targets), which the check reads where it asks the parser's
	/// own slices
	pub fn new(
		src: &'a str,
		parsed: &'a str,
		options: &'c Options<'c>,
		offsets: &'c Utf16Offsets,
		route: &'c mut Route<'h>,
		mode: Mode,
		allocator: &'c Allocator,
	) -> Self {
		let mut parents = Vec::with_capacity(64);
		parents.push(false);
		Self {
			src,
			options,
			shapes: Shapes::new(options.config),
			offsets,
			route,
			edits: Vec::with_capacity((src.len() / 64).min(65536)),
			parents,
			rewriting: true,
			functions: 0,
			cx: Cx::default(),
			chain_out: false,
			var_place: VarPlace::Statement,
			loop_assignments: String::new(),
			method_value: None,
			statement_start: None,
			headed: std::cell::Cell::new(None),
			discarded: None,
			marks: 0,
			key: options.params.key.clone(),
			declined: None,
			early: Checker::new(parsed, mode),
			pending_method: None,
			setter_value: None,
			allocator,
			bad_pattern: false,
			rebound: std::collections::HashMap::new(),
			own_arguments: Vec::with_capacity(16),
			require_shadowed: 0,
		}
	}

	/// whether a regular expression literal's pattern does not compile
	pub fn bad_pattern(&self) -> bool {
		self.bad_pattern
	}

	/// the edits, how many functions are marked, the key the marks name, the
	/// holder of the script's text (when the walk made it) and why the walk
	/// declined the script
	pub fn finish(self) -> (Vec<Edit>, u32, Option<String>, Option<Decline>) {
		(self.edits, self.marks, self.key, self.declined)
	}

	/// why the walk declined the script, if it did (it may have left a
	/// part unwalked then)
	pub fn declined(&self) -> Option<Decline> {
		self.declined
	}

	/// V8's verdict on the script, from the check this walk drove
	pub fn verdict(&self) -> Verdict {
		self.early.verdict()
	}

	pub fn push(&mut self, edit: Edit) {
		self.edits.push(edit);
	}

	pub fn route(&mut self, kind: u32, text: &str) -> Option<String> {
		(self.route)(kind, text)
	}

	fn decline(&mut self, why: Decline) {
		self.declined.get_or_insert(why);
	}

	// ---- text ----

	/// the access API's name: what the temporaries the rewriter declares
	/// start with
	fn access(&self) -> &'c str {
		&self.options.config.names.access
	}

	/// the access API as a rewritten script reaches it: a property of a
	/// number literal (`0..$s$j`), which no binding of the page's, no `with`
	/// object and no eval'd declaration can stand in for, where a name is
	/// whatever the page's scopes make of it
	fn api(&self) -> &'c str {
		&self.options.config.api
	}

	fn slice(&self, span: Span) -> &'a str {
		&self.src[span.start as usize..span.end as usize]
	}

	/// `$s$j.name(`, ahead of a node at `at`: with a space when the token
	/// before it would run into the name (`return"a"[i]`)
	fn head(&self, at: u32, name: &str) -> String {
		let glued = at > 0 && ident_byte(self.src.as_bytes()[at as usize - 1]);
		if self.statement_start == Some(at) {
			// the statement now starts with this name: nothing inside it
			// opens the statement any more (open_paren)
			self.headed.set(Some(at));
		}
		let api = self.api();
		let mut out = String::with_capacity(usize::from(glued) + api.len() + 2 + name.len());
		if glued {
			out.push(' ');
		}
		out.push_str(api);
		out.push('.');
		out.push_str(name);
		out.push('(');
		out
	}

	/// an opening parenthesis ahead of a replacement at `at`: behind a `;`
	/// where the statement before could take it as a call's
	fn open_paren(&self, at: u32) -> &'static str {
		if self.statement_start != Some(at) || self.headed.get() == Some(at) {
			return "(";
		}
		let before = self.src[..at as usize].trim_end_matches(js_whitespace);
		if before.is_empty() || before.ends_with(';') || before.ends_with('{') { "(" } else { ";(" }
	}

	/// the page's text of a node as a string literal, for a helper to name
	/// it in an error; in parentheses where the JavaScript rewriter puts them
	fn partial(&self, span: Span) -> String {
		let text = self.slice(span);
		if self.parents.last().copied().unwrap_or(false) {
			quote_wrapped("(", text, ")")
		} else {
			quote(text)
		}
	}

	/// a call's or construction's text for a helper's error (`callText`)
	fn call_text(&self, callee: &Expression, args: &[Argument], optional: bool, new: bool) -> String {
		let callee = unparen(callee);
		let plain = !new
			&& (Mem::of(callee).is_some()
				|| matches!(
					callee,
					Expression::Identifier(_)
						| Expression::CallExpression(_)
						| Expression::ChainExpression(_)
						| Expression::ThisExpression(_)
				));
		let mut out = String::new();
		if new {
			out.push_str("new ");
		}
		if !plain {
			out.push('(');
		}
		out.push_str(self.slice(callee.span()));
		if !plain {
			out.push(')');
		}
		if optional {
			out.push_str("?.");
		}
		out.push('(');
		for (i, arg) in args.iter().enumerate() {
			if i > 0 {
				out.push_str(", ");
			}
			out.push_str(if matches!(arg, Argument::SpreadElement(_)) { "...0" } else { "0" });
		}
		out.push(')');
		quote(&out)
	}

	/// the first `target` at or after `from`, past whitespace and comments
	fn find(&self, from: u32, target: u8) -> Option<u32> {
		let bytes = self.src.as_bytes();
		let mut at = from as usize;
		while at < bytes.len() {
			if bytes[at] == target {
				return Some(at as u32);
			}
			if bytes[at] == b'/' && bytes.get(at + 1) == Some(&b'*') {
				at = at + 2 + self.src[at + 2..].find("*/")? + 2;
			} else if bytes[at] == b'/' && bytes.get(at + 1) == Some(&b'/') {
				at += self.src[at..].find(['\n', '\r', '\u{2028}', '\u{2029}'])?;
			} else {
				at += 1;
			}
		}
		None
	}

	/// whether what follows `at` is a new line that starts with a token a
	/// call's `)` would take as its own continuation, where the `++` of a
	/// postfix update did not
	fn joins_next_line(&self, at: u32) -> bool {
		let mut rest = &self.src[at as usize..];
		let mut line = false;
		loop {
			let trimmed = rest.trim_start_matches(|c: char| {
				if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
					line = true;
				}
				js_whitespace(c)
			});
			if let Some(comment) = trimmed.strip_prefix("/*") {
				let Some(end) = comment.find("*/") else {
					return false;
				};
				if comment[..end].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
					line = true;
				}
				rest = &comment[end + 2..];
			} else if trimmed.starts_with("//") {
				let Some(end) = trimmed.find(['\n', '\r', '\u{2028}', '\u{2029}']) else {
					return false;
				};
				rest = &trimmed[end..];
			} else {
				return line && trimmed.starts_with(['(', '[', '`']);
			}
		}
	}

	// ---- edits ----

	fn wrap(&mut self, span: Span, before: String, after: String) {
		let before = self.spaced(span.start, before, span.start);
		let after = self.spaced(span.end, after, span.end);
		self.edits.push(Edit::wrap(espan(span), text(before), text(after)));
	}

	fn replace(&mut self, start: u32, end: u32, with: String) {
		let with = self.spaced(start, with, end);
		self.edits.push(Edit::replace(EditSpan::new(start, end), text(with)));
	}

	/// `with`, put in the place of the source from `start` to `end`, kept a
	/// token of its own: a space where it would run into a word of the page's
	/// text before or after it (minified `for(const{a}of b)` has none between
	/// its pattern and `of`, and the pattern's stand-in ends in a name)
	fn spaced(&self, start: u32, mut with: String, end: u32) -> String {
		let wb = with.as_bytes();
		if wb.is_empty() {
			return with;
		}
		let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b == b'\\' || b >= 0x80;
		let src = self.src.as_bytes();
		let ahead = word(wb[0]) && start > 0 && word(src[start as usize - 1]);
		let behind = word(wb[wb.len() - 1]) && (end as usize) < src.len() && word(src[end as usize]);
		match (ahead, behind) {
			(false, false) => with,
			(false, true) => {
				with.push(' ');
				with
			}
			(true, false) => {
				let mut out = String::with_capacity(with.len() + 1);
				out.push(' ');
				out.push_str(&with);
				out
			}
			(true, true) => {
				let mut out = String::with_capacity(with.len() + 2);
				out.push(' ');
				out.push_str(&with);
				out.push(' ');
				out
			}
		}
	}

	/// `walk` with the parent of what it visits an expression or not
	fn under(&mut self, expression: bool, walk: impl FnOnce(&mut Self)) {
		self.parents.push(expression);
		walk(self);
		self.parents.pop();
	}

	/// an operand of a helper's call: its parent is that call
	fn operand(&mut self, e: &Expression<'a>) {
		self.cx = Cx::default();
		self.under(true, |walker| walker.visit_expression(e));
		self.chain_out = false;
	}

	/// the part `span` as the walk rewrites it, as text
	fn render(&mut self, span: Span, walk: impl FnOnce(&mut Self)) -> String {
		let outer = std::mem::take(&mut self.edits);
		walk(self);
		let inner = std::mem::replace(&mut self.edits, outer);
		match apply_range(self.src, espan(span), inner) {
			Ok(text) => text,
			Err(_) => {
				self.decline(Decline::Edits);
				String::new()
			}
		}
	}

	fn seq(&self, node: Span, name: &str) -> Seq {
		Seq {
			node,
			cursor: node.start,
			pending: self.head(node.start, name),
		}
	}

	/// the pending text in place of what stands up to `to`
	fn seq_flush(&mut self, seq: &mut Seq, to: u32) {
		let pending = std::mem::take(&mut seq.pending);
		if seq.cursor < to {
			self.replace(seq.cursor, to, pending);
		} else if !pending.is_empty() {
			if seq.cursor == seq.node.start {
				self.wrap(seq.node, pending, String::new());
			} else {
				self.decline(Decline::Shape);
			}
		}
		seq.cursor = to;
	}

	/// the next operand, visited where it stands
	fn seq_operand(&mut self, seq: &mut Seq, e: &Expression<'a>) {
		self.seq_flush(seq, e.span().start);
		if matches!(e, Expression::SequenceExpression(_)) {
			// `o[a, b]`: one argument of the helper, not two
			self.wrap(e.span(), "(".into(), ")".into());
		}
		self.operand(e);
		seq.cursor = e.span().end;
	}

	/// the arguments, between `open` and (when `close` is given) `close`;
	/// without `close` the call's own closing parenthesis stays
	fn seq_arguments(&mut self, seq: &mut Seq, args: &[Argument<'a>], open: &str, close: Option<&str>) {
		seq.pending.push_str(open);
		let (Some(first), Some(last)) = (args.first(), args.last()) else {
			seq.pending.push_str(close.unwrap_or(")"));
			return;
		};
		self.seq_flush(seq, first.span().start);
		self.under(true, |walker| {
			for arg in args {
				walker.visit_argument(arg);
			}
		});
		match close {
			Some(close) => {
				seq.cursor = last.span().end;
				seq.pending.push_str(close);
			}
			None => seq.cursor = seq.node.end,
		}
	}

	fn seq_end(&mut self, seq: Seq) {
		if seq.cursor < seq.node.end {
			self.replace(seq.cursor, seq.node.end, seq.pending);
		} else if !seq.pending.is_empty() {
			self.wrap(seq.node, String::new(), seq.pending);
		}
	}

	/// the key of a member as a helper's argument: a name quoted, a
	/// computed key visited where it stands
	fn seq_key(&mut self, seq: &mut Seq, m: Mem<'_, 'a>) {
		seq.pending.push_str(", ");
		match m {
			Mem::Static(m) => seq.pending.push_str(&quote(m.property.name.as_str())),
			Mem::Computed(m) => self.seq_operand(seq, &m.expression),
			Mem::Private(_) => self.decline(Decline::Shape),
		}
	}

	/// whether `arguments` where the walk stands is the innermost
	/// function's own arguments object for certain
	fn own_arguments(&mut self) -> bool {
		let Some(&Some(function)) = self.own_arguments.last() else {
			return false;
		};
		!crate::args::rebound_in(function, &mut self.rebound)
	}

	// ---- marks ----

	fn key(&mut self) -> &str {
		if self.key.is_none() {
			// (the holder a script with a marked function is written with,
			// where the rewriter runs where no page does, is written into the
			// output once the syntax tree has gone: src/rewrite.rs)
			self.key = Some(source_key(self.src));
		}
		self.key.as_deref().unwrap_or_default()
	}

	/// where in the kept text a UTF-16 position of this script stands
	fn shifted(&self, position: u32) -> u32 {
		let mut shift = 0;
		for (from, by) in &self.options.params.shifts {
			if position < *from {
				break;
			}
			shift = *by;
		}
		(i64::from(position) + shift).max(0) as u32
	}

	/// the end of the token at `at` when a mark can follow it: a word, or
	/// one of the punctuators a function's source starts with
	fn first_token_end(&self, at: u32) -> Option<u32> {
		let bytes = self.src.as_bytes();
		let first = *bytes.get(at as usize)?;
		if matches!(first, b'(' | b'[' | b'*') {
			return Some(at + 1);
		}
		let mut end = at as usize + usize::from(first == b'#');
		let start = end;
		while end < bytes.len() && ident_byte(bytes[end]) {
			end += 1;
		}
		(end > start && bytes.get(end) != Some(&b'\\')).then_some(end as u32)
	}

	/// the mark of the function at `span`, after the token that ends at `at`
	fn mark(&mut self, at: Option<u32>, span: Span) {
		if !self.options.config.passes.function_marks {
			return;
		}
		let Some(at) = at else {
			return;
		};
		self.marks += 1;
		let start = self.shifted(self.offsets.convert(span.start));
		let end = self.shifted(self.offsets.convert(span.end));
		let mark = function_mark(self.key(), start, end.max(start));
		self.edits.push(Edit::insert(at, text(mark), 0));
	}

	/// the mark of a method, getter or setter: its source starts after
	/// `static`, and the mark follows its first token
	fn mark_method(&mut self, span: Span, key: &PropertyKey<'a>, computed: bool, is_static: bool) {
		let start = if is_static { self.after_static(span.start) } else { span.start };
		let at = if !computed && key.span().start == start {
			Some(key.span().end)
		} else {
			self.first_token_end(start)
		};
		self.mark(at, Span::new(start, span.end));
	}

	/// the position after `static` and what follows it up to the method's own source
	fn after_static(&self, start: u32) -> u32 {
		let mut at = start as usize + "static".len();
		loop {
			let rest = &self.src[at..];
			if rest.starts_with("/*") {
				match rest[2..].find("*/") {
					Some(end) => at += end + 4,
					None => return at as u32,
				}
			} else if rest.starts_with("//") {
				match rest.find(['\n', '\r', '\u{2028}', '\u{2029}']) {
					Some(end) => at += end,
					None => return at as u32,
				}
			} else {
				match rest.chars().next() {
					Some(c) if js_whitespace(c) => at += c.len_utf8(),
					_ => return at as u32,
				}
			}
		}
	}

	// ---- reads ----

	/// parentheses around the helper's call about to stand for `span`,
	/// where `new` would take the call for its own
	fn paren(&mut self, span: Span, cx: Cx) {
		if cx.new_callee {
			self.wrap(span, "(".into(), ")".into());
		}
	}

	fn identifier_read(&mut self, id: &IdentifierReference<'a>, cx: Cx) {
		let name = id.name.as_str();
		if self.options.config.passes.cjs && name == "require" && self.require_shadowed == 0 {
			self.paren(id.span, cx);
			let api = self.api();
			let mut out = String::with_capacity(api.len() + 8);
			out.push_str(api);
			out.push_str(".require");
			self.replace(id.span.start, id.span.end, out);
			return;
		}
		if !self.options.config.passes.globals {
			return;
		}
		if self.shapes.routes(name) {
			self.paren(id.span, cx);
			let head = self.head(id.span.start, "get");
			if self.options.config.passes.safe_globals {
				let mut out = String::with_capacity(head.len() + name.len() * 3 + 32);
				out.push_str(&head);
				out.push_str("typeof ");
				out.push_str(name);
				out.push_str(" < \"u\" ? ");
				out.push_str(name);
				out.push_str(" : void 0, \"");
				push_quoted(&mut out, name);
				out.push_str("\")");
				self.replace(id.span.start, id.span.end, out);
			} else {
				let mut tail = String::with_capacity(name.len() + 5);
				tail.push_str(", \"");
				push_quoted(&mut tail, name);
				tail.push_str("\")");
				self.wrap(id.span, head, tail);
			}
		}
	}

	/// a member the rewriter leaves as it is: its object is still read, and
	/// a computed key too
	fn plain_member(&mut self, m: Mem<'_, 'a>, cx: Cx) {
		if let Mem::Private(private) = m {
			self.early.private_use(private.field.name.as_str());
		}
		let object = m.object();
		self.cx = Cx {
			no_index: false,
			continues: true,
			new_callee: cx.new_callee,
			tag: false,
		};
		self.under(true, |walker| walker.visit_expression(object));
		if std::mem::take(&mut self.chain_out) && !m.optional() {
			// the object became a helper's call that answers undefined where
			// the chain short-circuited: the rest must keep short-circuiting
			let (target, with) = match m {
				Mem::Computed(_) => (b'[', "?.["),
				_ => (b'.', "?."),
			};
			match self.find(object.span().end, target) {
				Some(at) => self.replace(at, at + 1, with.to_owned()),
				None => self.decline(Decline::Shape),
			}
		}
		// (a computed key is an expression like any other: `delete o[location]`)
		if let Mem::Computed(m) = m {
			self.cx = Cx::default();
			self.under(true, |walker| walker.visit_expression(&m.expression));
		}
		self.chain_out = false;
	}

	fn member_read(&mut self, m: Mem<'_, 'a>, cx: Cx) {
		if m.on_super() {
			return self.super_read(m, cx);
		}
		let routed = self.shapes.routes_member(m, cx.no_index);
		// (a tag on a member of a helper's value, top.f`t`: V8 would name the
		// helper's call when it is no function, so the call is the access
		// API's too, as for a call)
		let named = cx.tag && !m.is_private() && self.shapes.prints_helper(m.object());
		if !routed && !named {
			return self.plain_member(m, cx);
		}
		let chained = m.optional() || in_optional_chain(m.object());
		let key_pure = match m {
			Mem::Computed(m) => pure(&m.expression),
			_ => true,
		};
		let span = m.span();
		self.paren(span, cx);
		if cx.tag {
			// o[k]`t`: the tag is called on its object, so what stands there is
			// the function the access API read, bound to it
			let partial = quote_wrapped("", self.slice(span), "()");
			let mut seq = self.seq(span, "fn2");
			self.seq_operand(&mut seq, m.object());
			self.seq_key(&mut seq, m);
			seq.pending.push_str(", ");
			seq.pending.push_str(&partial);
			seq.pending.push(')');
			self.seq_end(seq);
			self.chain_out = false;
			return;
		}
		if (chained && !key_pure) || (m.optional() && cx.continues) {
			// a?.b[k()], a?.[k].x: the key is evaluated only past the links
			// that can short-circuit, and the rest of the chain follows
			let mut seq = self.seq(span, "lazy");
			self.seq_operand(&mut seq, m.object());
			seq.pending.push_str(")?.(");
			match m {
				Mem::Static(m) => seq.pending.push_str(&quote(m.property.name.as_str())),
				Mem::Computed(m) => self.seq_operand(&mut seq, &m.expression),
				Mem::Private(_) => {}
			}
			seq.pending.push(')');
			self.seq_end(seq);
			self.chain_out = false;
			return;
		}
		// `arguments[i]` of a function's own arguments object (src/args.rs)
		let own = !chained && matches!(m, Mem::Computed(_)) && is_arguments(m.object()) && self.own_arguments();
		let helper = if own {
			"arg"
		} else {
			"get2"
		};
		let mut seq = self.seq(span, helper);
		self.seq_operand(&mut seq, m.object());
		self.seq_key(&mut seq, m);
		if chained {
			seq.pending.push_str(", true");
		}
		seq.pending.push(')');
		self.seq_end(seq);
		self.chain_out = chained && cx.continues;
	}

	// ---- super ----

	/// `super.top` reads the home object's prototype with `this` as the
	/// receiver: the window's own getter when both are the window, and
	/// `super.eval(code)` is the real eval. `super` is no value a helper can
	/// take, so the member stays where it is and the helper is handed what
	/// it read, or arrows that read and write it
	fn super_key<'b>(&self, m: Mem<'b, 'a>) -> SuperKey<'b, 'a> {
		match m {
			Mem::Static(s) if self.shapes.routes(s.property.name.as_str()) => {
				SuperKey::Named(s.property.name.as_str())
			}
			Mem::Computed(c) => match unparen(&c.expression) {
				Expression::StringLiteral(s) => match s.value.as_str() {
					Some(key) if self.shapes.routes(key) => SuperKey::Named(key),
					_ => SuperKey::Leave,
				},
				key if is_literal(key) => SuperKey::Leave,
				_ => SuperKey::Computed(&c.expression),
			},
			_ => SuperKey::Leave,
		}
	}

	/// `t$p => super[t$p], (t$p, t$v) => super[t$p] = t$v`
	fn super_arrows(&self) -> String {
		let [_, prop, value] = &self.options.config.temps;
		let mut out = String::with_capacity(prop.len() * 4 + value.len() * 2 + 32);
		out.push_str(prop);
		out.push_str(" => super[");
		out.push_str(prop);
		out.push_str("], (");
		out.push_str(prop);
		out.push_str(", ");
		out.push_str(value);
		out.push_str(") => super[");
		out.push_str(prop);
		out.push_str("] = ");
		out.push_str(value);
		out
	}

	/// `(t$p => $s$j.get(super[t$p], t$p))($s$j.key((this, `, for a key
	/// known only when it runs: `this` first, as `super[k]` asks for the
	/// this binding before it evaluates `k` (a derived constructor's
	/// `super[super()]` throws the ReferenceError and calls nothing)
	fn super_computed_read(&self) -> String {
		let api = self.api();
		let prop = &self.options.config.temps[1];
		let mut out = String::with_capacity(prop.len() * 3 + api.len() * 2 + 36);
		out.push('(');
		out.push_str(prop);
		out.push_str(" => ");
		out.push_str(api);
		out.push_str(".get(super[");
		out.push_str(prop);
		out.push_str("], ");
		out.push_str(prop);
		out.push_str("))(");
		out.push_str(api);
		out.push_str(".key((this, ");
		out
	}

	/// `super.top` as a value: `$s$j.get(super.top, "top")`
	fn super_read(&mut self, m: Mem<'_, 'a>, cx: Cx) {
		let key = self.super_key(m);
		// (a tag keeps its `this`)
		if cx.tag || matches!(key, SuperKey::Leave) {
			return self.plain_member(m, cx);
		}
		self.early.super_property();
		let span = m.span();
		self.paren(span, cx);
		match key {
			SuperKey::Named(name) => {
				let head = self.head(span.start, "get");
				let mut tail = String::with_capacity(name.len() + 5);
				tail.push_str(", \"");
				push_quoted(&mut tail, name);
				tail.push_str("\")");
				self.wrap(span, head, tail);
			}
			SuperKey::Computed(k) => {
				let mut open = self.open_paren(span.start);
				let read = self.super_computed_read();
				open.push_str(&read[1..]);
				self.replace(span.start, k.span().start, open);
				self.operand(k);
				self.replace(k.span().end, span.end, ")))".into());
			}
			SuperKey::Leave => {}
		}
		self.chain_out = false;
	}

	/// `super.eval(code)`, `super[k](...)`: what was read, called with the
	/// method's `this`; false for a member left as written
	fn super_call(&mut self, c: &CallExpression<'a>, m: Mem<'_, 'a>) -> bool {
		let key = self.super_key(m);
		if matches!(key, SuperKey::Leave) {
			return false;
		}
		self.early.super_property();
		let span = m.span();
		let api = self.api();
		let call_text = self.call_text(&c.callee, &c.arguments, c.optional, false);
		let opt_tail = if c.optional { ", true)" } else { ")" };
		let mut after = String::with_capacity(8 + call_text.len() + opt_tail.len());
		after.push_str(", this, ");
		after.push_str(&call_text);
		after.push_str(opt_tail);
		let head = self.head(span.start, "smethod");
		match key {
			SuperKey::Named(name) => {
				let mut open = String::with_capacity(head.len() + api.len() + 5);
				open.push_str(&head);
				open.push_str(api);
				open.push_str(".get(");
				let mut tail = String::with_capacity(name.len() + after.len() + 5);
				tail.push_str(", \"");
				push_quoted(&mut tail, name);
				tail.push_str("\")");
				tail.push_str(&after);
				self.wrap(span, open, tail);
			}
			SuperKey::Computed(k) => {
				let read = self.super_computed_read();
				let mut open = String::with_capacity(head.len() + read.len());
				open.push_str(&head);
				open.push_str(&read);
				self.replace(span.start, k.span().start, open);
				self.operand(k);
				let mut tail = String::with_capacity(3 + after.len());
				tail.push_str(")))");
				tail.push_str(&after);
				self.replace(k.span().end, span.end, tail);
			}
			SuperKey::Leave => {}
		}
		self.cx = Cx::default();
		self.under(true, |walker| walker.visit_arguments(&c.arguments));
		self.chain_out = false;
		true
	}

	/// `super.location = v`, `super[k] += v`, `super[k]++`:
	/// `$s$j.sset(key, this, read, write, operate, value)`, where `operate`
	/// is the operator as for set2; false for a member left as written. A
	/// computed key is handed over as it is, after `this` (`(this, k)`):
	/// `sset` converts it where the write would, after the value (and
	/// before the read of a compound one, again)
	fn super_write(
		&mut self,
		span: Span,
		m: Mem<'_, 'a>,
		operate: String,
		value: Option<&Expression<'a>>,
		end: &str,
	) -> bool {
		let key = self.super_key(m);
		if matches!(key, SuperKey::Leave) {
			return false;
		}
		self.early.super_property();
		let arrows = self.super_arrows();
		let mut rest = String::with_capacity(arrows.len() + operate.len() + 12);
		rest.push_str(", this, ");
		rest.push_str(&arrows);
		rest.push_str(", ");
		rest.push_str(&operate);
		rest.push_str(", ");
		if value.is_some() {
			// (the value is the assignment's last operand)
			self.wrap(span, String::new(), ")".into());
		}
		let head = self.head(span.start, "sset");
		let key_end = match key {
			SuperKey::Named(name) => {
				let mut text = String::with_capacity(head.len() + name.len() + rest.len() + 2);
				text.push_str(&head);
				text.push('"');
				push_quoted(&mut text, name);
				text.push('"');
				text.push_str(&rest);
				match value {
					Some(value) => self.replace(span.start, value.span().start, text),
					None => {
						text.reserve(10 + end.len());
						text.push_str("undefined)");
						text.push_str(end);
						self.replace(span.start, span.end, text);
						return true;
					}
				}
				None
			}
			SuperKey::Computed(k) => {
				let mut open = head;
				open.push_str("(this, ");
				self.replace(span.start, k.span().start, open);
				self.operand(k);
				Some(k.span().end)
			}
			SuperKey::Leave => None,
		};
		match (key_end, value) {
			(Some(at), Some(value)) => {
				let mut mid = String::with_capacity(1 + rest.len());
				mid.push(')');
				mid.push_str(&rest);
				self.replace(at, value.span().start, mid);
				self.operand(value);
			}
			(Some(at), None) => {
				let mut tail = String::with_capacity(11 + rest.len() + end.len());
				tail.push(')');
				tail.push_str(&rest);
				tail.push_str("undefined)");
				tail.push_str(end);
				self.replace(at, span.end, tail);
			}
			(None, Some(value)) => self.operand(value),
			(None, None) => {}
		}
		true
	}

	/// `[super.location] = a`, `for (super[k] of a)`: the pattern-target
	/// form, `$s$j.sref(key, this, read, write).value`; false for a member
	/// left as written
	fn super_ref(&mut self, m: Mem<'_, 'a>) -> bool {
		let key = self.super_key(m);
		if matches!(key, SuperKey::Leave) {
			return false;
		}
		self.early.super_property();
		let span = m.span();
		let arrows = self.super_arrows();
		let mut rest = String::with_capacity(arrows.len() + 15);
		rest.push_str(", this, ");
		rest.push_str(&arrows);
		rest.push_str(").value");
		let head = self.head(span.start, "sref");
		match key {
			SuperKey::Leave => return false,
			SuperKey::Named(name) => {
				let mut out = String::with_capacity(head.len() + name.len() + rest.len() + 2);
				out.push_str(&head);
				out.push('"');
				push_quoted(&mut out, name);
				out.push('"');
				out.push_str(&rest);
				self.replace(span.start, span.end, out);
			}
			SuperKey::Computed(k) => {
				let mut open = head;
				open.push_str("(this, ");
				self.replace(span.start, k.span().start, open);
				self.operand(k);
				let mut tail = String::with_capacity(1 + rest.len());
				tail.push(')');
				tail.push_str(&rest);
				self.replace(k.span().end, span.end, tail);
			}
		}
		true
	}

	// ---- calls ----

	fn call(&mut self, c: &CallExpression<'a>, cx: Cx) {
		if matches!(c.callee, Expression::Super(_)) {
			// `super(...)`: the callee is no `super` member
			self.early.super_call();
			self.cx = Cx::default();
			self.under(true, |walker| walker.visit_arguments(&c.arguments));
			self.chain_out = false;
			return;
		}
		if self.options.config.passes.post_message {
			if let Some(m) = post_message(c) {
				return self.post(c, m);
			}
		}
		let callee = unparen(&c.callee);
		// (`eval?.(code)` is no direct eval: the name is read like any other.
		// `eval(...a)` is one in Chrome, with or without other arguments)
		if self.options.config.passes.eval
			&& matches!(callee, Expression::Identifier(id) if id.name == "eval")
			&& !c.arguments.is_empty()
			&& !c.optional
		{
			return self.direct_eval(c);
		}
		if let Some(m) = Mem::of(callee).filter(|m| m.on_super()) {
			if self.super_call(c, m) {
				return;
			}
		}
		match Mem::of(callee) {
			Some(m) if !m.is_private() && !m.on_super() => {
				let routed = self.shapes.routes_member(m, true);
				if !routed && self.shapes.prints_helper(m.object()) {
					// a call V8 would name with a helper's call in its
					// message when it fails: the call is the access API's
					let chained = m.optional() || in_optional_chain(m.object());
					if !chained && !c.optional && pure_arguments(&c.arguments) {
						return self.call2(c, m, 0, true);
					}
					return self.method(c, m, chained, cx);
				}
				if routed {
					let chained = m.optional() || in_optional_chain(m.object());
					let args_pure = pure_arguments(&c.arguments);
					let key_pure = match m {
						Mem::Computed(m) => pure(&m.expression),
						_ => true,
					};
					if (chained && !key_pure)
						|| ((chained || c.optional) && !args_pure)
						|| (m.optional() && cx.continues)
					{
						return self.method(c, m, chained, cx);
					}
					if !args_pure {
						return self.fn2(c, m);
					}
					let links = u8::from(chained) | (u8::from(c.optional) << 1);
					self.call2(c, m, links, false);
					self.chain_out = chained && cx.continues;
					return;
				}
			}
			Some(_) => {}
			None => {
				if !c.optional && self.shapes.prints_helper(callee) {
					let partial = self.call_text(&c.callee, &c.arguments, false, false);
					let mut seq = self.seq(c.span, "fcall");
					self.seq_operand(&mut seq, &c.callee);
					self.seq_arguments(&mut seq, &c.arguments, ", [", Some("], "));
					seq.pending.push_str(&partial);
					seq.pending.push(')');
					return self.seq_end(seq);
				}
			}
		}
		self.cx = Cx {
			no_index: true,
			continues: true,
			new_callee: false,
			tag: false,
		};
		self.under(true, |walker| {
			walker.visit_expression(&c.callee);
			walker.chain_out = false;
			walker.visit_arguments(&c.arguments);
		});
		self.chain_out = false;
	}

	/// `$s$j.call2(o, k, [...], text, links)`, or `call3` for `o[k].m()`
	/// where the read and the call go in one helper
	fn call2(&mut self, c: &CallExpression<'a>, m: Mem<'_, 'a>, links: u8, may_read: bool) {
		let partial = self.call_text(&c.callee, &c.arguments, c.optional, false);
		let inner = Mem::of(unparen(m.object()))
			.filter(|inner| may_read && self.shapes.routes_member(*inner, false));
		let mut seq = self.seq(c.span, if inner.is_some() { "call3" } else { "call2" });
		match inner {
			Some(inner) => {
				self.seq_operand(&mut seq, inner.object());
				self.seq_key(&mut seq, inner);
			}
			None => self.seq_operand(&mut seq, m.object()),
		}
		self.seq_key(&mut seq, m);
		self.seq_arguments(&mut seq, &c.arguments, ", [", Some("], "));
		seq.pending.push_str(&partial);
		if links > 0 {
			let _ = write!(seq.pending, ", {links}");
		}
		seq.pending.push(')');
		self.seq_end(seq);
	}

	/// `$s$j.fn2(o, k, text)(...)`: a call whose arguments do work. The
	/// method is read before they are evaluated, as natively (a null object
	/// throws before any of them runs, and what they do to the member comes
	/// too late for this call)
	fn fn2(&mut self, c: &CallExpression<'a>, m: Mem<'_, 'a>) {
		let partial = self.call_text(&c.callee, &c.arguments, false, false);
		let mut seq = self.seq(c.span, "fn2");
		self.seq_operand(&mut seq, m.object());
		self.seq_key(&mut seq, m);
		seq.pending.push_str(", ");
		seq.pending.push_str(&partial);
		seq.pending.push(')');
		self.seq_arguments(&mut seq, &c.arguments, "(", None);
		self.seq_end(seq);
		self.chain_out = false;
	}

	/// `$s$j.method(o, chained, optional, text)?.(k)?.(...)`: the key and
	/// the arguments are evaluated only past the links that can short-circuit
	fn method(&mut self, c: &CallExpression<'a>, m: Mem<'_, 'a>, chained: bool, cx: Cx) {
		let partial = self.call_text(&c.callee, &c.arguments, c.optional, false);
		// a call that was in no optional chain may have what a chain cannot:
		// a member of it assigned (`o[k].m(f()).x = 1`), a tag. The lazy form
		// is then a chain of its own, in parentheses
		if !chained && !c.optional && (cx.continues || cx.tag) {
			let open = self.open_paren(c.span.start);
			self.wrap(c.span, open.into(), ")".into());
		}
		let mut seq = self.seq(c.span, "method");
		self.seq_operand(&mut seq, m.object());
		seq.pending.push_str(", ");
		seq.pending.push_str(if chained { "true" } else { "false" });
		seq.pending.push_str(", ");
		seq.pending.push_str(if c.optional { "true" } else { "false" });
		seq.pending.push_str(", ");
		seq.pending.push_str(&partial);
		seq.pending.push_str(")?.(");
		match m {
			Mem::Static(m) => seq.pending.push_str(&quote(m.property.name.as_str())),
			Mem::Computed(m) => self.seq_operand(&mut seq, &m.expression),
			Mem::Private(_) => {}
		}
		self.seq_arguments(&mut seq, &c.arguments, ")?.(", None);
		self.seq_end(seq);
		self.chain_out = false;
	}

	/// a message posted to a window goes out from the caller's realm
	fn post(&mut self, c: &CallExpression<'a>, m: Mem<'_, 'a>) {
		let partial = self.call_text(&c.callee, &c.arguments, c.optional, false);
		let args = &c.arguments;
		// which links may short-circuit: the object's (`w?.postMessage(m)`:
		// nothing is posted when w is nullish, and a w without the method
		// still throws), the call's (`w.postMessage?.(m)`), both or neither
		let object = m.optional() || in_optional_chain(m.object());
		let links = match (object, c.optional) {
			(false, false) => "1",
			(true, false) => "2",
			(false, true) => "3",
			(true, true) => "0",
		};
		if !pure_arguments(args) {
			// w?.postMessage(f()): f is not called when nothing is posted;
			// w.postMessage(f()): the method is read before f is called, and
			// a nullish w throws before it
			let mut seq = self.seq(c.span, "poster");
			self.seq_operand(&mut seq, m.object());
			seq.pending.push_str(", ");
			seq.pending.push_str(&partial);
			seq.pending.push_str(", ");
			seq.pending.push_str(links);
			self.seq_arguments(&mut seq, args, if links == "1" { ")(" } else { ")?.(" }, None);
			return self.seq_end(seq);
		}
		let mut seq = self.seq(c.span, "post");
		self.seq_operand(&mut seq, m.object());
		self.seq_arguments(&mut seq, args, ", [", Some("], "));
		seq.pending.push_str(links);
		seq.pending.push_str(", ");
		seq.pending.push_str(&partial);
		seq.pending.push(')');
		self.seq_end(seq);
	}

	/// `eval(code)`: the real eval gets the code rewritten in the caller's
	/// scope, anything else named eval the arguments as they are
	fn direct_eval(&mut self, c: &CallExpression<'a>) {
		let (Some(first), Some(last)) = (c.arguments.first(), c.arguments.last()) else {
			return;
		};
		let span = Span::new(first.span().start, last.span().end);
		let args = self.render(span, |walker| {
			walker.under(true, |walker| {
				for arg in &c.arguments {
					walker.visit_argument(arg);
				}
			});
		});
		let api = self.api();
		let open = self.open_paren(c.span.start);
		let mut out = String::with_capacity(open.len() + api.len() * 2 + args.len() * 2 + 44);
		out.push_str(open);
		out.push_str(api);
		out.push_str(".isEval(eval) ? eval(");
		out.push_str(api);
		out.push_str(".evalScope(");
		out.push_str(&args);
		out.push_str(")) : eval(");
		out.push_str(&args);
		out.push_str("))");
		self.replace(c.span.start, c.span.end, out);
	}

	fn new_expression(&mut self, n: &NewExpression<'a>, cx: Cx) {
		let callee = unparen(&n.callee);
		let partial = || self.call_text(&n.callee, &n.arguments, false, true);
		match Mem::of(callee) {
			Some(m) if !m.is_private() && !m.on_super() => {
				let routed = self.shapes.routes_member(m, true);
				if routed && !pure_arguments(&n.arguments) {
					// new o[k](f()): the constructor is read before f is called
					let partial = partial();
					self.paren(n.span, cx);
					let mut seq = self.seq(n.span, "fnew");
					self.seq_operand(&mut seq, &n.callee);
					self.seq_arguments(&mut seq, &n.arguments, ", [", Some("], "));
					seq.pending.push_str(&partial);
					seq.pending.push(')');
					return self.seq_end(seq);
				}
				if routed
					|| (self.shapes.prints_helper(m.object()) && pure_arguments(&n.arguments))
				{
					let partial = partial();
					self.paren(n.span, cx);
					let mut seq = self.seq(n.span, "new2");
					self.seq_operand(&mut seq, m.object());
					self.seq_key(&mut seq, m);
					self.seq_arguments(&mut seq, &n.arguments, ", [", Some("], "));
					seq.pending.push_str(&partial);
					seq.pending.push(')');
					return self.seq_end(seq);
				}
			}
			Some(_) => {}
			None => {
				if self.shapes.prints_helper(callee) {
					let partial = partial();
					self.paren(n.span, cx);
					let mut seq = self.seq(n.span, "fnew");
					self.seq_operand(&mut seq, &n.callee);
					self.seq_arguments(&mut seq, &n.arguments, ", [", Some("], "));
					seq.pending.push_str(&partial);
					seq.pending.push(')');
					return self.seq_end(seq);
				}
			}
		}
		self.cx = Cx {
			no_index: true,
			continues: false,
			new_callee: true,
			tag: false,
		};
		self.under(true, |walker| {
			walker.visit_expression(&n.callee);
			walker.visit_arguments(&n.arguments);
		});
	}

	fn spread(&mut self, s: &SpreadElement<'a>, shape: &str) {
		if self.rewriting && !shape.is_empty() && self.shapes.prints_helper(&s.argument) {
			// iterated by the access API first, which fails as the page's
			// expression would
			let head = self.head(s.argument.span().start, "iter");
			let slice = self.slice(inner_span(&s.argument));
			let mut tail = String::with_capacity(shape.len() + slice.len() + 9);
			tail.push_str(", \"");
			tail.push_str(shape);
			tail.push_str("\", \"");
			push_quoted(&mut tail, slice);
			tail.push_str("\")");
			self.wrap(s.argument.span(), head, tail);
			return self.operand(&s.argument);
		}
		self.cx = Cx::default();
		self.under(false, |walker| walker.visit_expression(&s.argument));
	}

	// ---- writes ----

	/// `(t$t, t$p, t$v) => ` and the write on `t$t[t$p]`
	fn setter(&self, write: impl FnOnce(&str, &str) -> String) -> String {
		let [target, prop, value] = &self.options.config.temps;
		let mut slot = String::with_capacity(target.len() + prop.len() + 2);
		slot.push_str(target);
		slot.push('[');
		slot.push_str(prop);
		slot.push(']');
		let body = write(&slot, value);
		let mut out = String::with_capacity(target.len() + prop.len() + value.len() + body.len() + 10);
		out.push('(');
		out.push_str(target);
		out.push_str(", ");
		out.push_str(prop);
		out.push_str(", ");
		out.push_str(value);
		out.push_str(") => ");
		out.push_str(&body);
		out
	}

	/// `$s$j.set1(name, "name", write, set, ` up to the value; `written`
	/// the name as the page wrote it, which `set` assigns (V8 13.7 and
	/// before take an escaped `eval` assigned to in strict code they compile
	/// lazily, and not the plain one)
	fn set1_head(&self, at: u32, name: &str, written: &str, write: String) -> String {
		let value = &self.options.config.temps[2];
		let mut out = self.head(at, "set1");
		out.reserve(name.len() * 2 + write.len() + value.len() * 2 + written.len() + 20);
		out.push_str(name);
		out.push_str(", \"");
		push_quoted(&mut out, name);
		out.push_str("\", ");
		out.push_str(&write);
		out.push_str(", ");
		out.push_str(value);
		out.push_str(" => ");
		out.push_str(written);
		out.push_str(" = ");
		out.push_str(value);
		out.push_str(", ");
		out
	}

	fn assignment(&mut self, a: &AssignmentExpression<'a>) {
		let operator = a.operator.as_str();
		match &a.left {
			AssignmentTarget::ArrayAssignmentTarget(_) | AssignmentTarget::ObjectAssignmentTarget(_) => {
				self.pattern_assignment(a)
			}
			AssignmentTarget::AssignmentTargetIdentifier(id) => {
				let name = id.name.as_str();
				self.early.assigned(name);
				if !self.shapes.routes(name) {
					return self.under(true, |walker| walker.visit_expression(&a.right));
				}
				if reads_first(a) {
					// location ||= f(), top += f(): the name is read before f
					// is called, and f is not called at all where the operator
					// short-circuits. The target becomes a reference the
					// operator itself reads and writes
					let text = self.ref1(id.span.start, name, self.slice(id.span));
					self.replace(id.span.start, id.span.end, text);
					self.cx = Cx::default();
					return self.under(true, |walker| walker.visit_expression(&a.right));
				}
				let write = self.setter(|slot, value| {
					let mut s = String::with_capacity(slot.len() + operator.len() + value.len() + 2);
					s.push_str(slot);
					s.push(' ');
					s.push_str(operator);
					s.push(' ');
					s.push_str(value);
					s
				});
				let head = self.set1_head(a.span.start, name, self.slice(id.span), write);
				self.wrap(a.span, String::new(), ")".into());
				self.replace(a.span.start, a.right.span().start, head);
				// the value is the page's expression (`location = f(() => top)`)
				self.operand(&a.right);
			}
			target => {
				let Some(member) = target.as_member_expression() else {
					return self.decline(Decline::Shape);
				};
				let m = Mem::of_member(member);
				if m.on_super() {
					if reads_first(a) && self.super_ref(m) {
						self.cx = Cx::default();
						return self.under(true, |walker| walker.visit_expression(&a.right));
					}
					let operate = self.setter(|slot, value| {
						let mut s = String::with_capacity(slot.len() + operator.len() + value.len() + 2);
						s.push_str(slot);
						s.push(' ');
						s.push_str(operator);
						s.push(' ');
						s.push_str(value);
						s
					});
					if self.super_write(a.span, m, operate, Some(&a.right), "") {
						return;
					}
				}
				if !self.shapes.routes_member(m, true) && !index_write(m, a) {
					self.plain_member(m, Cx::default());
					return self.under(true, |walker| walker.visit_expression(&a.right));
				}
				if reads_first(a) {
					// o[k] ||= f(), o[k] += f(): as for a name, above
					self.member_ref(m);
					self.cx = Cx::default();
					return self.under(true, |walker| walker.visit_expression(&a.right));
				}
				let write = self.setter(|slot, value| {
					let mut s = String::with_capacity(slot.len() + operator.len() + value.len() + 2);
					s.push_str(slot);
					s.push(' ');
					s.push_str(operator);
					s.push(' ');
					s.push_str(value);
					s
				});
				let mut seq = self.seq(a.span, "set2");
				self.seq_operand(&mut seq, m.object());
				self.seq_key(&mut seq, m);
				seq.pending.push_str(", ");
				seq.pending.push_str(&write);
				seq.pending.push_str(", ");
				self.seq_operand(&mut seq, &a.right);
				seq.pending.push(')');
				self.seq_end(seq);
			}
		}
	}

	/// `({ top: t } = o)`, `[a] = location`: the source goes through the
	/// access API, which resolves the unforgeables the pattern reads and
	/// fails naming the page's expression
	fn pattern_assignment(&mut self, a: &AssignmentExpression<'a>) {
		let mut rests = Vec::new();
		let spec = match self.shapes.target_spec(&a.left, &mut rests) {
			Ok(spec) => spec,
			Err(_) => return self.decline(Decline::Shape),
		};
		let right = a.right.span();
		let api = self.api();
		let source = || self.slice(inner_span(&a.right));
		let wrapped = match &spec {
			// an array pattern's source is iterated: checked by the access API
			// first, then wrapped
			Some(spec) if iterates(spec) => {
				let mut head = self.head(right.start, "pattern");
				head.reserve(api.len() + 6);
				head.push_str(api);
				head.push_str(".iter(");
				let src = source();
				let mut tail = String::with_capacity(src.len() + 32);
				tail.push_str(", \"assign\", \"");
				push_quoted(&mut tail, src);
				tail.push_str("\"), ");
				push_spec_text(&mut tail, spec, &push_quoted);
				tail.push(')');
				Some((head, tail))
			}
			Some(spec) => {
				let partial = self.partial(a.span);
				let mut tail = String::with_capacity(partial.len() + 24);
				tail.push_str(", ");
				push_spec_text(&mut tail, spec, &push_quoted);
				tail.push_str(", ");
				tail.push_str(&partial);
				tail.push(')');
				Some((self.head(right.start, "pattern"), tail))
			}
			None if self.shapes.prints_helper(&a.right) => Some(match &a.left {
				AssignmentTarget::ArrayAssignmentTarget(_) => {
					let src = source();
					let mut tail = String::with_capacity(src.len() + 16);
					tail.push_str(", \"assign\", \"");
					push_quoted(&mut tail, src);
					tail.push_str("\")");
					(self.head(right.start, "iter"), tail)
				}
				_ => {
					let partial = self.partial(a.span);
					let mut tail = String::with_capacity(partial.len() + 3);
					tail.push_str(", ");
					tail.push_str(&partial);
					tail.push(')');
					(self.head(right.start, "coerce"), tail)
				}
			}),
			None => None,
		};
		self.drop_rest_dots(&rests);
		self.under(true, |walker| {
			if let Some(pattern) = a.left.as_assignment_target_pattern() {
				walker.visit_assignment_target_pattern(pattern);
			}
		});
		match wrapped {
			Some((before, after)) => {
				// the assignment's value is its source, not what the access
				// API wrapped it in (`r = ({ top: t } = o)`): unwrapped where
				// the value goes anywhere
				if self.discarded != Some(a.span) {
					let head = self.head(a.span.start, "source");
					self.wrap(a.span, head, ")".into());
				}
				self.wrap(right, before, after);
				self.operand(&a.right);
			}
			None => self.under(true, |walker| walker.visit_expression(&a.right)),
		}
	}

	/// an array rest that is a pattern the access API wraps is printed as a
	/// plain last element, which the wrapped source answers with the rest
	fn drop_rest_dots(&mut self, rests: &[Span]) {
		for rest in rests {
			self.replace(rest.start, rest.end, String::new());
		}
	}

	fn update(&mut self, u: &UpdateExpression<'a>) {
		let operator = u.operator.as_str();
		let write = |slot: &str, _: &str| {
			let mut s = String::with_capacity(operator.len() + slot.len());
			if u.prefix {
				s.push_str(operator);
				s.push_str(slot);
			} else {
				s.push_str(slot);
				s.push_str(operator);
			}
			s
		};
		// a `)` where the `++` stood takes a `(` on the next line as a call
		let end = if !u.prefix && self.joins_next_line(u.span.end) { ";" } else { "" };
		match &u.argument {
			SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
				let name = id.name.as_str();
				self.early.assigned(name);
				if !self.shapes.routes(name) {
					return;
				}
				let mut head = self.set1_head(u.span.start, name, self.slice(id.span), self.setter(write));
				head.reserve(10 + end.len());
				head.push_str("undefined)");
				head.push_str(end);
				self.replace(u.span.start, u.span.end, head);
			}
			target => {
				let Some(member) = target.as_member_expression() else {
					return self.decline(Decline::Shape);
				};
				let m = Mem::of_member(member);
				if m.on_super() && self.super_write(u.span, m, self.setter(write), None, end) {
					return;
				}
				if !self.shapes.routes_member(m, true) {
					return self.plain_member(m, Cx::default());
				}
				let write = self.setter(write);
				let mut seq = self.seq(u.span, "set2");
				self.seq_operand(&mut seq, m.object());
				self.seq_key(&mut seq, m);
				seq.pending.push_str(", ");
				seq.pending.push_str(&write);
				seq.pending.push_str(", undefined)");
				seq.pending.push_str(end);
				self.seq_end(seq);
			}
		}
	}

	/// the target a pattern or a loop head writes (`[x] = a`, `for (x of
	/// a)`): a reference no helper's call can stand for, so a location
	/// there becomes a member whose write routes like the assignment
	fn pattern_target(&mut self, target: &SimpleAssignmentTarget<'a>) {
		match target {
			SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
				self.early.assigned(id.name.as_str());
				// (and `eval`, whose write the access API stores as the eval
				// itself: `[eval] = [saved]`)
				if self.options.config.passes.globals
					&& (id.name == "location" || id.name == "eval")
					&& self.shapes.routes(id.name.as_str())
				{
					let text = self.ref1(id.span.start, id.name.as_str(), self.slice(id.span));
					self.replace(id.span.start, id.span.end, text);
				}
			}
			target => {
				let Some(member) = target.as_member_expression() else {
					return self.decline(Decline::Shape);
				};
				let m = Mem::of_member(member);
				if m.on_super() {
					if !self.super_ref(m) {
						self.plain_member(m, Cx::default());
					}
					return;
				}
				// (so does `eval`, which a write stores as the eval itself, and
				// a key known only when it runs, which may be either:
				// `[window[k]] = [url]`)
				let computed = self.options.config.passes.member_access
					&& matches!(m, Mem::Computed(c) if !is_literal(unparen(&c.expression)));
				let routed_key = self.options.config.passes.globals
					&& m.literal_key()
						.is_some_and(|k| (k == "location" || k == "eval") && self.shapes.routes(k));
				if computed || routed_key {
					self.member_ref(m);
				} else {
					self.plain_member(m, Cx::default());
				}
			}
		}
	}

	/// `$s$j.ref2(o, k, write).value`: a member as a reference the access
	/// API reads and writes. The write is the page's own code's (`write`, an
	/// arrow written where the member stood), so it fails as the member's
	/// would there: silently in sloppy code, with a TypeError in strict code
	fn member_ref(&mut self, m: Mem<'_, 'a>) {
		let write = self.setter(|slot, value| {
			let mut s = String::with_capacity(slot.len() + value.len() + 3);
			s.push_str(slot);
			s.push_str(" = ");
			s.push_str(value);
			s
		});
		let mut seq = self.seq(m.span(), "ref2");
		self.seq_operand(&mut seq, m.object());
		self.seq_key(&mut seq, m);
		seq.pending.push_str(", ");
		seq.pending.push_str(&write);
		seq.pending.push_str(").value");
		self.seq_end(seq);
	}

	/// `$s$j.ref1(location, t$v => location = t$v).value`, and for `eval`
	/// the name too: `$s$j.ref1(eval, t$v => eval = t$v, "eval").value`
	/// (`written` as `set1_head`'s)
	fn ref1(&self, at: u32, name: &str, written: &str) -> String {
		let value = &self.options.config.temps[2];
		let mut out = self.head(at, "ref1");
		out.reserve(name.len() * 2 + value.len() * 2 + written.len() + 24);
		out.push_str(name);
		out.push_str(", ");
		out.push_str(value);
		out.push_str(" => ");
		out.push_str(written);
		out.push_str(" = ");
		out.push_str(value);
		if name != "location" {
			out.push_str(", \"");
			push_quoted(&mut out, name);
			out.push('"');
		}
		out.push_str(").value");
		out
	}

	// ---- declarations ----

	/// `var location = v` in a classic script outside any function assigns
	/// the window's location: bound to a temporary and assigned, so the
	/// assignment routes like `location = v`
	fn var_location(&mut self, decl: &VariableDeclaration<'a>, place: VarPlace) {
		let mut sites = Vec::new();
		if self.options.config.passes.globals && self.shapes.routes("location") {
			for declarator in &decl.declarations {
				if declarator.init.is_some() || place == VarPlace::Loop {
					bindings_named(&declarator.id, "location", false, &mut sites);
				}
			}
		}
		if sites.is_empty() {
			return;
		}
		let access = self.access();
		let assignments = self.location_assignments(&sites);
		match place {
			VarPlace::Statement => {
				let end = if self.slice(decl.span).ends_with(';') { "" } else { ";" };
				let cap = end.len() + assignments.iter().map(|s| s.len() + 1).sum::<usize>() + 1;
				let mut tail = String::with_capacity(cap);
				tail.push_str(end);
				for (i, a) in assignments.iter().enumerate() {
					if i > 0 {
						tail.push(';');
					}
					tail.push_str(a);
				}
				tail.push_str(";}");
				self.wrap(decl.span, "{".into(), tail);
			}
			VarPlace::Loop => {
				let cap = assignments.iter().map(|s| s.len() + 1).sum::<usize>();
				let mut s = String::with_capacity(cap);
				for (i, a) in assignments.iter().enumerate() {
					if i > 0 {
						s.push(';');
					}
					s.push_str(a);
				}
				s.push(';');
				self.loop_assignments = s;
			}
			VarPlace::ForInit => {
				let cap = access.len() + 12 + assignments.iter().map(|s| s.len() + 2).sum::<usize>();
				let mut tail = String::with_capacity(cap);
				tail.push_str(", ");
				tail.push_str(access);
				tail.push('l');
				let _ = write!(tail, "{}", sites.len());
				tail.push_str(" = (");
				for (i, a) in assignments.iter().enumerate() {
					if i > 0 {
						tail.push_str(", ");
					}
					tail.push_str(a);
				}
				tail.push(')');
				self.wrap(decl.span, String::new(), tail);
			}
		}
	}

	/// each binding named location renamed to a temporary: the assignments
	/// that route the temporaries' values
	fn location_assignments(&mut self, sites: &[(Span, bool)]) -> Vec<String> {
		let access = self.access();
		let write = self.setter(|slot, value| {
			let mut s = String::with_capacity(slot.len() + value.len() + 3);
			s.push_str(slot);
			s.push_str(" = ");
			s.push_str(value);
			s
		});
		let mut assignments = Vec::new();
		for (index, (span, shorthand)) in sites.iter().enumerate() {
			let mut temp = String::with_capacity(access.len() + 8);
			temp.push_str(access);
			temp.push('l');
			push_usize(&mut temp, index);
			let mut head = self.set1_head(0, "location", "location", write.clone());
			head.reserve(temp.len() + 1);
			head.push_str(&temp);
			head.push(')');
			assignments.push(head);
			let renamed = if *shorthand {
				let mut s = String::with_capacity(10 + temp.len());
				s.push_str("location: ");
				s.push_str(&temp);
				s
			} else {
				temp
			};
			self.replace(span.start, span.end, renamed);
		}
		assignments
	}

	/// `PATTERN = SOURCE` for a pattern moved to where it has a source (a
	/// parameter's, a loop head's, a catch clause's), the source wrapped as
	/// a declaration's or an assignment's is: `page` is the pattern as the
	/// page wrote it, for the error a null or undefined source throws
	fn moved_declarator(
		&self,
		moved: &str,
		page: &str,
		source: &str,
		spec: Option<&[(String, Spec)]>,
		assign: bool,
	) -> String {
		let api = self.api();
		let (open, close) = if assign { ("(", ")") } else { ("", "") };
		match spec {
			None => {
				let mut out = String::with_capacity(open.len() + moved.len() + 3 + source.len() + close.len());
				out.push_str(open);
				out.push_str(moved);
				out.push_str(" = ");
				out.push_str(source);
				out.push_str(close);
				out
			}
			Some(spec) if iterates(spec) => {
				let kind = if assign { "assign" } else { "array" };
				let mut out = String::with_capacity(
					open.len() + moved.len() + api.len() * 2 + source.len() * 2 + kind.len() + close.len() + 48,
				);
				out.push_str(open);
				out.push_str(moved);
				out.push_str(" = ");
				out.push_str(api);
				out.push_str(".pattern(");
				out.push_str(api);
				out.push_str(".iter(");
				out.push_str(source);
				out.push_str(", \"");
				out.push_str(kind);
				out.push_str("\", \"");
				push_quoted(&mut out, source);
				out.push_str("\"), ");
				push_spec_text(&mut out, spec, &push_quoted);
				out.push(')');
				out.push_str(close);
				out
			}
			Some(spec) => {
				let mut out = String::with_capacity(
					open.len() * 2 + moved.len() + api.len() + page.len() + source.len() * 2 + close.len() * 2 + 48,
				);
				out.push_str(open);
				out.push_str(moved);
				out.push_str(" = ");
				out.push_str(api);
				out.push_str(".pattern(");
				out.push_str(source);
				out.push_str(", ");
				push_spec_text(&mut out, spec, &push_quoted);
				out.push_str(", \"");
				out.push_str(open);
				push_quoted(&mut out, page);
				out.push('=');
				push_quoted(&mut out, source);
				out.push_str(close);
				out.push_str("\")");
				out.push_str(close);
				out
			}
		}
	}

	/// a pattern as the walk rewrites it (its computed keys and defaults
	/// are the page's expressions), to be written elsewhere
	fn moved_pattern(&mut self, pattern: &BindingPattern<'a>, rests: &[Span]) -> String {
		self.render(pattern.span(), |walker| {
			walker.drop_rest_dots(rests);
			walker.under(false, |walker| walker.visit_binding_pattern(pattern));
		})
	}

	/// the spec of a binding pattern, declining the script for a key the
	/// walk cannot name
	fn binding_spec(&mut self, pattern: &BindingPattern<'a>, rests: &mut Vec<Span>) -> Option<Vec<(String, Spec)>> {
		match self.shapes.binding_spec(pattern, rests) {
			Ok(spec) => spec,
			Err(_) => {
				self.decline(Decline::Shape);
				None
			}
		}
	}

	/// whether a parameter list can take the rest parameter
	/// `slot_parameters` adds: it has none of its own, and its closing
	/// parenthesis is where the list ends
	fn slots(&self, params: &FormalParameters<'a>) -> bool {
		params.rest.is_none() && params.span.end > 0 && self.src.as_bytes().get(params.span.end as usize - 1) == Some(&b')')
	}

	/// `function f({ top: t }, u = t) {}`: a parameter pattern has no source
	/// to wrap, so the parameter becomes a plain one and the pattern is
	/// bound from it in a rest parameter added at the end of the list, as a
	/// default of a property no array has:
	/// `f($s$ja0, u = void 0, ...{ $s$jp0: { top: t } = $s$j.pattern($s$ja0, ...), $s$jp1: u = ... })`.
	/// So it is bound where the page's pattern is, in the parameters' own
	/// scope, when the function is called (a generator's body runs at its
	/// first `next()`, too late for a TypeError of the pattern or a getter
	/// it reads); every later parameter that evaluates anything (a default,
	/// a pattern) is moved after it in the same way, so they run in the
	/// page's order. A rest parameter counts in no function's length, and
	/// each moved parameter keeps its place and its default, so the length
	/// is what it was. (A list that has a rest of its own, or a setter's,
	/// takes no other: those are bound at the top of the body,
	/// `hoist_parameters`.)
	fn slot_parameters(&mut self, params: &FormalParameters<'a>) {
		let access = self.access();
		let mut slots: Vec<String> = Vec::new();
		for (index, param) in params.items.iter().enumerate() {
			// (its names are declared before it is walked, a parameter at a
			// time, as the check's own walk does)
			self.early.param(param);
			let (target, default) = match (&param.pattern, param.initializer.as_deref()) {
				(BindingPattern::AssignmentPattern(ap), _) => (&ap.left, Some(&ap.right)),
				(pattern, initializer) => (pattern, initializer),
			};
			let mut rests = Vec::new();
			let spec = self.binding_spec(target, &mut rests);
			let moving = !slots.is_empty();
			// before the first pattern moved, and after it a name with no
			// default (it evaluates nothing), the parameter stays as it is
			if spec.is_none()
				&& (!moving || (default.is_none() && matches!(target, BindingPattern::BindingIdentifier(_))))
			{
				self.visit_formal_parameter(param);
				continue;
			}
			let mut temp = String::with_capacity(access.len() + 8);
			temp.push_str(access);
			temp.push('a');
			push_usize(&mut temp, index);
			let span = target.span();
			let page = self.slice(span);
			let moved = self.moved_pattern(target, &rests);
			let source = match default {
				// the first: its default stays on the parameter, which is
				// evaluated in its place
				Some(default) if !moving => {
					self.replace(span.start, span.end, temp.clone());
					self.cx = Cx::default();
					self.under(false, |walker| walker.visit_expression(default));
					temp
				}
				// a later one: the default is taken in the rest, in order
				Some(default) => {
					let right = self.render(default.span(), |walker| {
						walker.cx = Cx::default();
						walker.under(true, |walker| walker.visit_expression(default));
					});
					let mut init = String::with_capacity(temp.len() + 9);
					init.push_str(&temp);
					init.push_str(" = void 0");
					self.replace(span.start, default.span().end, init);
					let mut s = String::with_capacity(temp.len() * 2 + right.len() + 18);
					s.push_str(&temp);
					s.push_str(" === void 0 ? ");
					s.push_str(&right);
					s.push_str(" : ");
					s.push_str(&temp);
					s
				}
				None => {
					self.replace(span.start, span.end, temp.clone());
					temp
				}
			};
			let declarator = self.moved_declarator(&moved, page, &source, spec.as_deref(), false);
			let mut slot = String::with_capacity(access.len() + 10 + declarator.len());
			slot.push_str(access);
			slot.push('p');
			push_usize(&mut slot, slots.len());
			slot.push_str(": ");
			slot.push_str(&declarator);
			slots.push(slot);
		}
		if slots.is_empty() {
			return;
		}
		// before the closing parenthesis, after a trailing comma of the
		// page's if there is one
		let close = params.span.end - 1;
		let from = params.items.last().map_or(params.span.start + 1, |param| param.span.end) as usize;
		let comma = trailing_comma(&self.src[from..close as usize]);
		let lead = if comma { " " } else { ", " };
		let cap = lead.len() + 7 + slots.iter().map(|s| s.len() + 2).sum::<usize>();
		let mut out = String::with_capacity(cap);
		out.push_str(lead);
		out.push_str("...{ ");
		for (i, s) in slots.iter().enumerate() {
			if i > 0 {
				out.push_str(", ");
			}
			out.push_str(s);
		}
		out.push_str(" }");
		self.edits.push(Edit::insert(close, text(out), 0));
	}

	/// `function f({ top: t }) {}`: a parameter pattern has no source to
	/// wrap, so the parameter becomes a plain one and the pattern a `var`
	/// at the top of the body, from it. A later parameter that mentions a
	/// name a moved pattern binds (`({ top: t }, u = t) => u`) is evaluated
	/// after it, in the body too: its own parameter keeps a default, so the
	/// function's length is what it was. The declarations to write there.
	fn hoist_parameters(&mut self, params: &FormalParameters<'a>) -> String {
		let access = self.access();
		let mut hoisted = Vec::new();
		let mut names: Vec<&str> = Vec::new();
		for (index, param) in params.items.iter().enumerate() {
			// (its names are declared before it is walked, a parameter at a
			// time, as the check's own walk does)
			self.early.param(param);
			let (target, default) = match (&param.pattern, param.initializer.as_deref()) {
				(BindingPattern::AssignmentPattern(ap), _) => (&ap.left, Some(&ap.right)),
				(pattern, initializer) => (pattern, initializer),
			};
			let mut rests = Vec::new();
			let spec = self.binding_spec(target, &mut rests);
			let mentioned = |e: &Expression, names: &[&str]| !names.is_empty() && mentions_expression(e, names);
			if spec.is_none() && (names.is_empty() || !mentions_param(param, &names)) {
				self.visit_formal_parameter(param);
				continue;
			}
			let mut temp = String::with_capacity(access.len() + 8);
			temp.push_str(access);
			temp.push('a');
			push_usize(&mut temp, index);
			let span = target.span();
			let page = self.slice(span);
			if spec.is_some() && default.is_none_or(|default| !mentioned(default, &names)) {
				bound_names(target, &mut names);
				let moved = self.moved_pattern(target, &rests);
				self.replace(span.start, span.end, temp.clone());
				hoisted.push(self.moved_declarator(&moved, page, &temp, spec.as_deref(), false));
				// the default stays on the parameter
				if let Some(default) = default {
					self.cx = Cx::default();
					self.under(false, |walker| walker.visit_expression(default));
				}
				continue;
			}
			bound_names(target, &mut names);
			let moved = self.moved_pattern(target, &rests);
			match default {
				None => {
					self.replace(span.start, span.end, temp.clone());
					hoisted.push(self.moved_declarator(&moved, page, &temp, spec.as_deref(), false));
				}
				Some(default) => {
					// `u = t`: the default is taken in the body, where `t` is bound
					let right = self.render(default.span(), |walker| {
						walker.cx = Cx::default();
						walker.under(true, |walker| walker.visit_expression(default));
					});
					let mut init = String::with_capacity(temp.len() + 9);
					init.push_str(&temp);
					init.push_str(" = void 0");
					self.replace(span.start, default.span().end, init);
					let mut source = String::with_capacity(temp.len() * 2 + right.len() + 18);
					source.push_str(&temp);
					source.push_str(" === void 0 ? ");
					source.push_str(&right);
					source.push_str(" : ");
					source.push_str(&temp);
					hoisted.push(self.moved_declarator(&moved, page, &source, spec.as_deref(), false));
				}
			}
		}
		if let Some(rest) = &params.rest {
			self.early.rest_param(&rest.rest);
			// `(...[{ top: t }]) => t`: the rest is an array of the arguments
			let argument = &rest.rest.argument;
			let mut rests = Vec::new();
			let spec = self.binding_spec(argument, &mut rests);
			if spec.is_none() && (names.is_empty() || !mentions_pattern(argument, &names)) {
				self.visit_formal_parameter_rest(rest);
			} else {
				let mut temp = String::with_capacity(access.len() + 8);
				temp.push_str(access);
				temp.push('a');
				push_usize(&mut temp, params.items.len());
				let span = argument.span();
				let page = self.slice(span);
				let moved = self.moved_pattern(argument, &rests);
				self.replace(span.start, span.end, temp.clone());
				hoisted.push(self.moved_declarator(&moved, page, &temp, spec.as_deref(), false));
			}
		}
		if hoisted.is_empty() {
			String::new()
		} else {
			let cap = 5 + hoisted.iter().map(|s| s.len() + 2).sum::<usize>();
			let mut out = String::with_capacity(cap);
			out.push_str("var ");
			for (i, h) in hoisted.iter().enumerate() {
				if i > 0 {
					out.push_str(", ");
				}
				out.push_str(h);
			}
			out.push(';');
			out
		}
	}

	/// a parameter list walked as it is (what the walk does not rewrite),
	/// with the check's hooks
	fn plain_parameters(&mut self, params: &FormalParameters<'a>) {
		for param in &params.items {
			self.early.param(param);
			self.visit_formal_parameter(param);
		}
		if let Some(rest) = &params.rest {
			self.early.rest_param(&rest.rest);
			self.visit_formal_parameter_rest(rest);
		}
	}

	/// `for (const { top: t } of a)`, `for ({ top: t } of a)`: a pattern with
	/// no source expression to wrap, like a parameter's. The head binds a
	/// temporary and the pattern moves to the top of the body as the
	/// declaration (or the assignment) it was, from that temporary. The
	/// statement to put there, the head rewritten.
	fn head_pattern(&mut self, left: &ForStatementLeft<'a>) -> Option<String> {
		let access = self.access();
		let mut temp = String::with_capacity(access.len() + 1);
		temp.push_str(access);
		temp.push('f');
		let mut rests = Vec::new();
		if let ForStatementLeft::VariableDeclaration(decl) = left {
			let [declarator] = decl.declarations.as_slice() else {
				return None;
			};
			let spec = self.binding_spec(&declarator.id, &mut rests)?;
			// (the declaration is not walked: its names are declared here)
			self.early.variable_declaration(decl);
			let span = declarator.id.span();
			let page = self.slice(span);
			// `for (var { location } of a)` outside any function: the
			// declaration in the body assigns the window's location
			let located = decl.kind == VariableDeclarationKind::Var && !self.options.module && self.functions == 0;
			let mut assignments = Vec::new();
			let moved = self.render(span, |walker| {
				if located {
					let mut sites = Vec::new();
					bindings_named(&declarator.id, "location", false, &mut sites);
					assignments = walker.location_assignments(&sites);
				}
				walker.drop_rest_dots(&rests);
				walker.under(false, |walker| walker.visit_binding_pattern(&declarator.id));
			});
			let mut const_temp = String::with_capacity(6 + temp.len());
			const_temp.push_str("const ");
			const_temp.push_str(&temp);
			self.replace(decl.span.start, decl.span.end, const_temp);
			let kind = decl.kind.as_str();
			let moved_decl = self.moved_declarator(&moved, page, &temp, Some(&spec), false);
			let mut declaration = String::with_capacity(kind.len() + 2 + moved_decl.len());
			declaration.push_str(kind);
			declaration.push(' ');
			declaration.push_str(&moved_decl);
			declaration.push(';');
			return Some(if assignments.is_empty() {
				declaration
			} else {
				let cap = 3 + declaration.len() + assignments.iter().map(|s| s.len() + 1).sum::<usize>();
				let mut out = String::with_capacity(cap);
				out.push('{');
				out.push_str(&declaration);
				for (i, a) in assignments.iter().enumerate() {
					if i > 0 {
						out.push(';');
					}
					out.push_str(a);
				}
				out.push_str(";}");
				out
			});
		}
		let target = left.as_assignment_target()?;
		let pattern = target.as_assignment_target_pattern()?;
		let spec = match self.shapes.target_spec(target, &mut rests) {
			Ok(spec) => spec?,
			Err(_) => {
				self.decline(Decline::Shape);
				return None;
			}
		};
		let span = target.span();
		let page = self.slice(span);
		let moved = self.render(span, |walker| {
			walker.drop_rest_dots(&rests);
			walker.under(true, |walker| walker.visit_assignment_target_pattern(pattern));
		});
		let mut const_temp = String::with_capacity(6 + temp.len());
		const_temp.push_str("const ");
		const_temp.push_str(&temp);
		self.replace(span.start, span.end, const_temp);
		let mut decl_out = self.moved_declarator(&moved, page, &temp, Some(&spec), true);
		decl_out.push(';');
		Some(decl_out)
	}

	/// a function's body with `hoisted` at its top, after the directive prologue
	fn function_body(&mut self, body: &FunctionBody<'a>, hoisted: String) {
		if !hoisted.is_empty() {
			// `function f({ top }) { 'use strict' }` is a SyntaxError the
			// plain parameter would hide
			if body.directives.iter().any(|directive| directive.directive == "use strict") {
				return self.decline(Decline::Invalid);
			}
			match body.directives.last() {
				Some(directive) => {
					let after = if self.slice(directive.span).ends_with(';') {
						hoisted
					} else {
						let mut s = String::with_capacity(1 + hoisted.len());
						s.push(';');
						s.push_str(&hoisted);
						s
					};
					self.wrap(directive.span, String::new(), after);
				}
				None => {
					let mut open = String::with_capacity(1 + hoisted.len());
					open.push('{');
					open.push_str(&hoisted);
					self.replace(body.span.start, body.span.start + 1, open);
				}
			}
		}
		self.visit_function_body(body);
	}

	/// a static import's or re-export's source, routed by the host
	fn route_source(&mut self, source: &StringLiteral<'a>, with: Option<&WithClause<'a>>) {
		if !self.rewriting || !self.options.config.passes.imports {
			return;
		}
		let Some(specifier) = source.value.as_str() else {
			return self.decline(Decline::Shape);
		};
		// a bare specifier is the import map's to resolve unless bare_imports is on
		if !self.options.config.passes.bare_imports && is_bare_specifier(specifier) {
			return;
		}
		let kind = with
			.and_then(|with| {
				with.with_entries.iter().find(|entry| match &entry.key {
					ImportAttributeKey::Identifier(id) => id.name == "type",
					ImportAttributeKey::StringLiteral(s) => s.value.as_str() == Some("type"),
				})
			})
			.and_then(|entry| entry.value.value.as_str())
			.unwrap_or("");
		let kind_utf16_len = if kind.is_ascii() {
			kind.len()
		} else {
			kind.encode_utf16().count()
		};
		let mut asked = String::with_capacity(kind.len() + specifier.len() + 12);
		let _ = write!(asked, "{kind_utf16_len}");
		asked.push(':');
		asked.push_str(kind);
		asked.push_str(specifier);
		match self.route(ROUTE_IMPORT, &asked) {
			Some(routed) => self.replace(source.span.start, source.span.end, quote(&routed)),
			None => self.decline(Decline::Route),
		}
	}
}

/// Whether a write reads its target before its value is evaluated and the
/// value does work: a compound or logical assignment (`o[k] += f()`,
/// `o[k] ??= f()`). A helper handed the value as an argument would evaluate
/// it first, and always
fn reads_first(a: &AssignmentExpression) -> bool {
	a.operator != AssignmentOperator::Assign && !pure(&a.right)
}

/// a URL-like specifier is absolute, scheme-relative, or starts with `/`,
/// `./`, `../`; anything else is bare (`BARE_SPECIFIER`). It is tested as the
/// URL parser reads it (`stripSpecifier` in src/scriptRoutes.ts): every tab,
/// newline and carriage return removed, leading and trailing C0 controls and
/// spaces trimmed, so `ht\rtp://h/x` and `  http://h/x` are the absolute
/// URLs Chrome fetches, not bare names
fn is_bare_specifier(specifier: &str) -> bool {
	let stripped: Vec<u8> = specifier
		.bytes()
		.filter(|&byte| !matches!(byte, b'\t' | b'\n' | b'\r'))
		.collect();
	let start = stripped.iter().position(|&byte| byte > 0x20).unwrap_or(stripped.len());
	let end = stripped.iter().rposition(|&byte| byte > 0x20).map_or(start, |at| at + 1);
	let bytes = &stripped[start..end.max(start)];
	if bytes.starts_with(b"/") || bytes.starts_with(b"./") || bytes.starts_with(b"../") {
		return false;
	}
	if !bytes.first().is_some_and(u8::is_ascii_alphabetic) {
		return true;
	}
	for byte in &bytes[1..] {
		match byte {
			b':' => return false,
			b'+' | b'.' | b'-' => {}
			byte if byte.is_ascii_alphanumeric() => {}
			_ => return true,
		}
	}
	true
}

/// every regular expression literal of a tree compiles (asked of what a
/// walk that declined may have left unwalked)
pub struct Patterns<'s, 'c> {
	pub src: &'s str,
	pub allocator: &'c Allocator,
	pub bad: bool,
}

impl<'a> Visit<'a> for Patterns<'_, '_> {
	fn visit_reg_exp_literal(&mut self, it: &RegExpLiteral<'a>) {
		if !self.bad && !pattern::compiles(self.allocator, &self.src[it.span.start as usize..it.span.end as usize]) {
			self.bad = true;
		}
	}
}

/// whether the text between a list's last item and its closing token holds
/// the list's trailing comma (outside its comments)
fn trailing_comma(between: &str) -> bool {
	let bytes = between.as_bytes();
	let mut at = 0;
	while at < bytes.len() {
		if bytes[at..].starts_with(b"/*") {
			at = between[at + 2..].find("*/").map_or(bytes.len(), |end| at + 2 + end + 2);
		} else if bytes[at..].starts_with(b"//") {
			at = between[at..].find(['\n', '\r', '\u{2028}', '\u{2029}']).map_or(bytes.len(), |end| at + end);
		} else if bytes[at] == b',' {
			return true;
		} else {
			at += 1;
		}
	}
	false
}

/// whether a parameter names any of `names` anywhere in it, as the
/// JavaScript rewriter's `mentions` finds an identifier node
fn mentions_param(param: &FormalParameter, names: &[&str]) -> bool {
	let mut finder = Mentions {
		names,
		found: false,
	};
	finder.visit_formal_parameter(param);
	finder.found
}

/// whether an expression names any of `names` anywhere in it
fn mentions_expression(e: &Expression, names: &[&str]) -> bool {
	let mut finder = Mentions {
		names,
		found: false,
	};
	finder.visit_expression(e);
	finder.found
}

/// whether a binding pattern names any of `names` anywhere in it
fn mentions_pattern(pattern: &BindingPattern, names: &[&str]) -> bool {
	let mut finder = Mentions {
		names,
		found: false,
	};
	finder.visit_binding_pattern(pattern);
	finder.found
}

struct Mentions<'n> {
	names: &'n [&'n str],
	found: bool,
}

impl Mentions<'_> {
	fn see(&mut self, name: &str) {
		if self.names.contains(&name) {
			self.found = true;
		}
	}
}

impl<'a> Visit<'a> for Mentions<'_> {
	fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
		self.see(it.name.as_str());
	}
	fn visit_binding_identifier(&mut self, it: &BindingIdentifier<'a>) {
		self.see(it.name.as_str());
	}
	fn visit_identifier_name(&mut self, it: &IdentifierName<'a>) {
		self.see(it.name.as_str());
	}
	fn visit_label_identifier(&mut self, it: &LabelIdentifier<'a>) {
		self.see(it.name.as_str());
	}
}

impl<'a> Walker<'a, '_, '_> {
	fn for_in(&mut self, it: &ForInStatement<'a>) {
		if !self.rewriting {
			return walk::walk_for_in_statement(self, it);
		}
		self.under(false, |walker| {
			walker.var_place = VarPlace::Loop;
			walker.visit_for_statement_left(&it.left);
			walker.var_place = VarPlace::Statement;
			let assignments = std::mem::take(&mut walker.loop_assignments);
			walker.cx = Cx::default();
			walker.visit_expression(&it.right);
			if !assignments.is_empty() {
				let mut open = String::with_capacity(1 + assignments.len());
				open.push('{');
				open.push_str(&assignments);
				walker.wrap(it.body.span(), open, "}".into());
			}
			walker.visit_statement(&it.body);
		});
	}

	fn for_of(&mut self, it: &ForOfStatement<'a>) {
		if !self.rewriting {
			return walk::walk_for_of_statement(self, it);
		}
		self.under(false, |walker| {
			// a pattern in the head moves to the body (`for ... in` hands out
			// strings, and keeps its head)
			let first = walker.head_pattern(&it.left);
			if first.is_none() {
				walker.var_place = VarPlace::Loop;
				walker.visit_for_statement_left(&it.left);
				walker.var_place = VarPlace::Statement;
			}
			let assignments = std::mem::take(&mut walker.loop_assignments);
			if !it.r#await && walker.shapes.prints_helper(&it.right) {
				let head = walker.head(it.right.span().start, "iter");
				let slice = walker.slice(inner_span(&it.right));
				let mut tail = String::with_capacity(slice.len() + 10);
				tail.push_str(", \"of\", \"");
				push_quoted(&mut tail, slice);
				tail.push_str("\")");
				walker.wrap(it.right.span(), head, tail);
				walker.operand(&it.right);
			} else {
				walker.cx = Cx::default();
				walker.visit_expression(&it.right);
			}
			// (the body stays a statement of its own: a block may declare a
			// name the head binds)
			if let Some(first) = first {
				let mut open = String::with_capacity(1 + first.len());
				open.push('{');
				open.push_str(&first);
				walker.wrap(it.body.span(), open, "}".into());
			} else if !assignments.is_empty() {
				let mut open = String::with_capacity(1 + assignments.len());
				open.push('{');
				open.push_str(&assignments);
				walker.wrap(it.body.span(), open, "}".into());
			}
			walker.visit_statement(&it.body);
		});
	}

	fn catch(&mut self, it: &CatchClause<'a>) {
		// `catch ({ top: t })`: the clause binds a temporary and the pattern
		// is declared from it at the top of the block (a name the pattern
		// binds cannot be declared again there, so the block is its scope)
		if let Some(param) = it.param.as_ref().filter(|_| self.rewriting) {
			let mut rests = Vec::new();
			if let Some(spec) = self.binding_spec(&param.pattern, &mut rests) {
				let access = self.access();
				let mut temp = String::with_capacity(access.len() + 1);
				temp.push_str(access);
				temp.push('c');
				let span = param.pattern.span();
				let page = self.slice(span);
				let moved = self.moved_pattern(&param.pattern, &rests);
				self.replace(span.start, span.end, temp.clone());
				let decl_body = self.moved_declarator(&moved, page, &temp, Some(&spec), false);
				let mut wrap_open = String::with_capacity(6 + decl_body.len());
				wrap_open.push_str("{let ");
				wrap_open.push_str(&decl_body);
				wrap_open.push(';');
				let open = it.body.span.start;
				self.replace(open, open + 1, wrap_open);
				// (the clause's scope is its block's: `catch_enter`)
				return walk::walk_block_statement(self, &it.body);
			}
		}
		let kind = AstKind::CatchClause(self.alloc(it));
		self.enter_node(kind);
		if let Some(param) = &it.param {
			self.visit_catch_parameter(param);
		}
		walk::walk_block_statement(self, &it.body);
		self.leave_node(kind);
	}
}

impl<'a> Visit<'a> for Walker<'a, '_, '_> {
	fn enter_node(&mut self, kind: AstKind<'a>) {
		// whether the node is an expression by its ESTree type's name
		let expression = match kind {
			AstKind::ParenthesizedExpression(_) => self.parents.last().copied().unwrap_or(false),
			AstKind::Class(class) => class.r#type == ClassType::ClassExpression,
			AstKind::Function(function) => function.r#type == FunctionType::FunctionExpression,
			AstKind::ArrayExpression(_)
			| AstKind::ArrowFunctionExpression(_)
			| AstKind::AssignmentExpression(_)
			| AstKind::AwaitExpression(_)
			| AstKind::BinaryExpression(_)
			| AstKind::CallExpression(_)
			| AstKind::ChainExpression(_)
			| AstKind::ComputedMemberExpression(_)
			| AstKind::ConditionalExpression(_)
			| AstKind::ExpressionStatement(_)
			| AstKind::ImportExpression(_)
			| AstKind::LogicalExpression(_)
			| AstKind::NewExpression(_)
			| AstKind::ObjectExpression(_)
			| AstKind::PrivateFieldExpression(_)
			| AstKind::PrivateInExpression(_)
			| AstKind::SequenceExpression(_)
			| AstKind::StaticMemberExpression(_)
			| AstKind::TaggedTemplateExpression(_)
			| AstKind::UnaryExpression(_)
			| AstKind::UpdateExpression(_)
			| AstKind::YieldExpression(_) => true,
			_ => false,
		};
		self.parents.push(expression);
	}

	fn leave_node(&mut self, _kind: AstKind<'a>) {
		self.parents.pop();
	}

	fn visit_expression(&mut self, e: &Expression<'a>) {
		if !self.rewriting {
			return walk::walk_expression(self, e);
		}
		let cx = std::mem::take(&mut self.cx);
		self.chain_out = false;
		match e {
			Expression::ParenthesizedExpression(p) => {
				// a parenthesis ends a chain, and is no place of its own (a tag
				// in parentheses is still called on its object: (o[k])`t`)
				self.cx = Cx {
					no_index: cx.no_index,
					continues: false,
					new_callee: false,
					tag: cx.tag,
				};
				walk::walk_parenthesized_expression(self, p);
				self.chain_out = false;
			}
			Expression::Identifier(id) => {
				self.early.reference(id.name.as_str());
				self.identifier_read(id, cx)
			}
			Expression::StaticMemberExpression(m) => self.member_read(Mem::Static(m), cx),
			Expression::ComputedMemberExpression(m) => self.member_read(Mem::Computed(m), cx),
			Expression::PrivateFieldExpression(m) => self.plain_member(Mem::Private(m), cx),
			Expression::CallExpression(c) => self.call(c, cx),
			Expression::NewExpression(n) => self.new_expression(n, cx),
			Expression::AssignmentExpression(a) => self.assignment(a),
			Expression::UpdateExpression(u) => self.update(u),
			Expression::BinaryExpression(b) => {
				self.early.binary(b);
				// `key in o`: the helpers live on the window, where natively
				// nothing has their names, so the access API answers an `in`
				// whose key is one or may be one (any key but a literal)
				let left = unparen(&b.left);
				let asked = self.options.config.passes.member_access
					&& b.operator == BinaryOperator::In
					&& match left {
						Expression::StringLiteral(s) => {
							s.value.as_str().is_some_and(|key| self.options.config.is_helper_key(key))
						}
						left => !is_literal(left),
					};
				if !asked {
					return walk::walk_binary_expression(self, b);
				}
				let head = self.head(b.span.start, "has");
				self.wrap(b.span, head, ")".into());
				self.operand(&b.left);
				self.replace(b.left.span().end, b.right.span().start, ", ".into());
				self.operand(&b.right);
			}
			Expression::UnaryExpression(u) => {
				self.early.unary(u);
				let argument = unparen(&u.argument);
				match u.operator {
					// `typeof top` must not throw in a worker, and `delete top`
					// is strict code's early error: eval code is strict by
					// its caller, which no rewrite sees, so the name stays
					// for V8 to refuse (and sloppy code's `delete top`
					// answers as it does natively)
					UnaryOperator::Typeof | UnaryOperator::Delete
						if matches!(argument, Expression::Identifier(_)) =>
					{
						if let Expression::Identifier(id) = argument {
							self.early.reference(id.name.as_str());
							if u.operator == UnaryOperator::Typeof && self.rewriting {
								let name = id.name.as_str();
								if self.options.config.passes.cjs
									&& name == "require"
									&& self.require_shadowed == 0
								{
									let api = self.api();
									let mut out = String::with_capacity(api.len() + 8);
									out.push_str(api);
									out.push_str(".require");
									self.replace(id.span.start, id.span.end, out);
								} else if self.options.config.passes.globals
									&& self.options.config.passes.safe_globals
									&& self.shapes.routes(name)
								{
									let head = self.head(id.span.start, "get");
									let qname = quote(name);
									let mut out =
										String::with_capacity(head.len() + name.len() * 2 + qname.len() + 26);
									out.push_str(head);
									out.push_str("typeof ");
									out.push_str(name);
									out.push_str(" < \"u\" ? ");
									out.push_str(name);
									out.push_str(" : void 0, ");
									out.push_str(&qname);
									out.push(')');
									self.replace(id.span.start, id.span.end, out);
								}
							}
						}
					}
					UnaryOperator::Delete if Mem::of(argument).is_some() => {
						if let Some(m) = Mem::of(argument) {
							self.plain_member(m, Cx::default());
						}
					}
					// (`delete o?.[k]` deletes the member too: a helper's call
					// there would read it and delete nothing)
					UnaryOperator::Delete
						if matches!(argument, Expression::ChainExpression(chain)
							if chain.expression.as_member_expression().is_some()) =>
					{
						if let Expression::ChainExpression(chain) = argument {
							if let Some(member) = chain.expression.as_member_expression() {
								self.plain_member(Mem::of_member(member), Cx::default());
							}
						}
					}
					_ => walk::walk_unary_expression(self, u),
				}
			}
			Expression::TaggedTemplateExpression(t) => {
				self.cx = Cx {
					no_index: true,
					continues: false,
					new_callee: cx.new_callee,
					tag: true,
				};
				self.under(true, |walker| walker.visit_expression(&t.tag));
				self.visit_template_literal(&t.quasi);
			}
			Expression::ImportExpression(i) => {
				self.early.import_expression(i);
				if i.phase.is_some() {
					return self.decline(Decline::Shape);
				}
				if !self.options.config.passes.imports {
					self.operand(&i.source);
					if let Some(options) = &i.options {
						self.operand(options);
					}
					return;
				}
				let api = self.api();
				let base = if self.options.module {
					"import.meta.url".to_owned()
				} else {
					// a classic script resolves against its own URL, which
					// only the rewriter knows
					quote(&self.options.params.url)
				};
				let head = match &i.options {
					None => {
						let mut h = self.head(i.span.start, "import");
						h.reserve(base.len() + 2);
						h.push_str(&base);
						h.push_str(", ");
						h
					}
					// the options pick the route and the browser checks
					// them, so the import stays the page's own, given the
					// routed URL: the specifier first, then the options
					Some(_) => {
						let mut h = self.open_paren(i.span.start);
						h.reserve(64 + api.len() * 3 + base.len());
						h.push_str("(s, o) => ");
						h.push_str(api);
						h.push_str(".imported(import(");
						h.push_str(api);
						h.push_str(".importRoute(");
						h.push_str(&base);
						h.push_str(", s, o), ");
						h.push_str(api);
						h.push_str(".importOptions())))(");
						h
					}
				};
				self.replace(i.span.start, i.source.span().start, head);
				let last = i.options.as_ref().unwrap_or(&i.source);
				self.replace(last.span().end, i.span.end, ")".into());
				// (both are the page's expressions, rewritten like any)
				self.operand(&i.source);
				if let Some(options) = &i.options {
					self.operand(options);
				}
			}
			Expression::ImportMeta(meta)
				if self.rewriting && self.options.config.passes.import_meta =>
			{
				let api = self.api();
				let url = &self.options.params.url;
				let mut out = String::with_capacity(api.len() + url.len() + 9);
				out.push_str(api);
				out.push_str(".meta(\"");
				push_quoted(&mut out, url);
				out.push_str("\")");
				self.replace(meta.span.start, meta.span.end, out);
			}
			Expression::V8IntrinsicExpression(_) => self.decline(Decline::Invalid),
			_ => walk::walk_expression(self, e),
		}
	}

	fn visit_chain_element(&mut self, it: &ChainElement<'a>) {
		if !self.rewriting {
			return walk::walk_chain_element(self, it);
		}
		let cx = Cx::default();
		self.cx = cx;
		match it {
			ChainElement::CallExpression(c) => self.call(c, cx),
			ChainElement::TSNonNullExpression(_) => self.decline(Decline::Shape),
			element => {
				let m = Mem::of_member(element.to_member_expression());
				if m.is_private() { self.plain_member(m, cx) } else { self.member_read(m, cx) }
			}
		}
		self.chain_out = false;
	}

	fn visit_member_expression(&mut self, it: &MemberExpression<'a>) {
		if !self.rewriting {
			return walk::walk_member_expression(self, it);
		}
		let cx = std::mem::take(&mut self.cx);
		let m = Mem::of_member(it);
		if m.is_private() { self.plain_member(m, cx) } else { self.member_read(m, cx) }
	}

	fn visit_arguments(&mut self, it: &oxc::allocator::Vec<'a, Argument<'a>>) {
		for argument in it {
			self.visit_argument(argument);
		}
	}

	fn visit_argument(&mut self, it: &Argument<'a>) {
		match it {
			Argument::SpreadElement(s) => self.spread(s, "args"),
			argument => {
				self.cx = Cx::default();
				self.visit_expression(argument.to_expression());
			}
		}
	}

	fn visit_array_expression_element(&mut self, it: &ArrayExpressionElement<'a>) {
		match it {
			ArrayExpressionElement::SpreadElement(s) => self.spread(s, "spread"),
			ArrayExpressionElement::Elision(_) => {}
			element => {
				self.cx = Cx::default();
				self.visit_expression(element.to_expression());
			}
		}
	}

	fn visit_spread_element(&mut self, it: &SpreadElement<'a>) {
		// an object's spread: it copies the own enumerable properties of
		// what it spreads with no call, a window's children, `top` and
		// `location` among them, so the access API looks at it first unless
		// it is no window for certain (the argument is otherwise read like
		// any expression, its parent the spread as it was)
		if self.rewriting && !spreads_plain(&it.argument) {
			let head = self.head(it.argument.span().start, "spread");
			self.wrap(it.argument.span(), head, ")".into());
		}
		self.spread(it, "");
	}

	fn visit_property_key(&mut self, it: &PropertyKey<'a>) {
		let Some(key) = it.as_expression() else {
			return;
		};
		// (a computed key is an expression like any other: `{ [location]: 1 }`)
		self.cx = Cx::default();
		self.under(false, |walker| walker.visit_expression(key));
	}

	fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
		self.early.property(it);
		if it.method || it.kind != PropertyKind::Init {
			self.mark_method(it.span, &it.key, it.computed, false);
		}
		if self.rewriting && it.shorthand {
			// `{ location }` reads the value: written out, with the read
			if let Expression::Identifier(id) = &it.value {
				let name = id.name.as_str();
				self.early.reference(name);
				if self.shapes.routes(name) {
					let api = self.api();
					let mut before = String::with_capacity(name.len() + api.len() + 7);
					before.push_str(name);
					before.push_str(": ");
					before.push_str(api);
					before.push_str(".get(");
					let mut after = String::with_capacity(name.len() + 5);
					after.push_str(", \"");
					push_quoted(&mut after, name);
					after.push_str("\")");
					self.wrap(id.span, before, after);
				}
				return;
			}
		}
		self.visit_property_key(&it.key);
		if it.method || it.kind != PropertyKind::Init {
			self.method_value = Some(it.value.span());
			self.pending_method = Some((it.value.span(), false));
		}
		if it.kind == PropertyKind::Set {
			self.setter_value = Some(it.value.span());
		}
		self.cx = Cx::default();
		self.under(false, |walker| walker.visit_expression(&it.value));
		self.method_value = None;
	}

	fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
		// (a constructor's source is its class's)
		if it.kind != MethodDefinitionKind::Constructor {
			self.mark_method(it.span, &it.key, it.computed, it.r#static);
		}
		let calls_super = self.early.method(it) == Some(true);
		self.under(false, |walker| {
			walker.visit_decorators(&it.decorators);
			walker.visit_property_key(&it.key);
			walker.method_value = Some(it.value.span);
			walker.pending_method = Some((it.value.span, calls_super));
			if it.kind == MethodDefinitionKind::Set {
				walker.setter_value = Some(it.value.span);
			}
			walker.visit_function(&it.value, it.kind.scope_flags());
			walker.method_value = None;
		});
	}

	fn visit_function(&mut self, it: &Function<'a>, _flags: ScopeFlags) {
		if self.method_value.take() != Some(it.span) {
			let at = self.first_token_end(it.span.start);
			self.mark(at, it.span);
		}
		// a method's value: whether it may call `super`
		let method = self
			.pending_method
			.take()
			.filter(|(span, _)| *span == it.span)
			.map(|(_, calls_super)| calls_super);
		let setter = self.setter_value.take() == Some(it.span);
		let shadow_req = self.options.config.passes.cjs
			&& (it.id.as_ref().is_some_and(|id| id.name == "require")
				|| params_bind(&it.params, "require")
				|| it.body.as_ref().is_some_and(|body| {
					body.statements.iter().any(|s| stmt_binds_lexical(s, "require"))
						|| stmts_bind_var(&body.statements, "require")
				}));
		if shadow_req {
			self.require_shadowed += 1;
		}
		self.functions += 1;
		self.own_arguments.push(Some(self.alloc(it)));
		let saved = self.early.function_enter(it, method);
		let directives = it.body.as_ref().map_or(&[][..], |body| &body.directives[..]);
		match (&it.body, self.rewriting) {
			(Some(body), true) => {
				self.parents.push(false);
				let hoisted = if !setter && self.slots(&it.params) {
					self.slot_parameters(&it.params);
					String::new()
				} else {
					self.hoist_parameters(&it.params)
				};
				self.early.params_leave(&it.params, method.is_some(), directives);
				self.function_body(body, hoisted);
				self.parents.pop();
			}
			_ => {
				// (its name is the check's, read by `function_enter`)
				let kind = AstKind::Function(self.alloc(it));
				self.enter_node(kind);
				self.plain_parameters(&it.params);
				self.early.params_leave(&it.params, method.is_some(), directives);
				if let Some(body) = &it.body {
					self.visit_function_body(body);
				}
				self.leave_node(kind);
			}
		}
		self.early.function_leave(saved);
		self.own_arguments.pop();
		self.functions -= 1;
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
		let at = self.first_token_end(it.span.start);
		self.mark(at, it.span);
		let shadow_req = self.options.config.passes.cjs
			&& (params_bind(&it.params, "require")
				|| match &it.body {
					ArrowFunctionBody::FunctionBody(body) => {
						body.statements.iter().any(|s| stmt_binds_lexical(s, "require"))
							|| stmts_bind_var(&body.statements, "require")
					}
					_ => false,
				});
		if shadow_req {
			self.require_shadowed += 1;
		}
		self.functions += 1;
		let saved = self.early.arrow_enter(it);
		if self.rewriting {
			self.parents.push(false);
			let hoisted = if self.slots(&it.params) {
				self.slot_parameters(&it.params);
				String::new()
			} else {
				self.hoist_parameters(&it.params)
			};
			self.early.arrow_params_leave(it);
			match &it.body {
				ArrowFunctionBody::FunctionBody(body) => self.function_body(body, hoisted),
				body => {
					let body = body.to_expression();
					self.cx = Cx::default();
					if hoisted.is_empty() {
						self.under(true, |walker| walker.visit_expression(body));
					} else {
						// the body becomes a block that returns it
						let mut open = String::with_capacity(8 + hoisted.len());
						open.push('{');
						open.push_str(&hoisted);
						open.push_str("return ");
						self.wrap(body.span(), open, ";}".into());
						self.under(false, |walker| walker.visit_expression(body));
					}
				}
			}
			self.parents.pop();
		} else {
			let kind = AstKind::ArrowFunctionExpression(self.alloc(it));
			self.enter_node(kind);
			self.plain_parameters(&it.params);
			self.early.arrow_params_leave(it);
			self.visit_arrow_function_body(&it.body);
			self.leave_node(kind);
		}
		self.early.function_leave(saved);
		self.functions -= 1;
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_class(&mut self, it: &Class<'a>) {
		let at = self
			.slice(it.span)
			.starts_with("class")
			.then(|| self.first_token_end(it.span.start))
			.flatten();
		self.mark(at, it.span);
		let shadow_req =
			self.options.config.passes.cjs && it.id.as_ref().is_some_and(|id| id.name == "require");
		if shadow_req {
			self.require_shadowed += 1;
		}
		let saved = self.early.class_enter(it);
		let kind = AstKind::Class(self.alloc(it));
		self.enter_node(kind);
		self.visit_decorators(&it.decorators);
		if let Some(id) = &it.id {
			self.visit_binding_identifier(id);
		}
		if let Some(heritage) = &it.heritage {
			self.visit_class_heritage(heritage);
		}
		let body = self.early.class_body_enter(it);
		self.visit_class_body(&it.body);
		self.early.class_leave(body, saved);
		self.leave_node(kind);
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
		let kind = AstKind::PropertyDefinition(self.alloc(it));
		self.enter_node(kind);
		self.visit_decorators(&it.decorators);
		self.visit_property_key(&it.key);
		if let Some(value) = &it.value {
			// (`arguments` is no name in an initializer: V8 refuses it)
			self.own_arguments.push(None);
			let saved = self.early.field_enter();
			self.visit_expression(value);
			self.early.field_leave(saved);
			self.own_arguments.pop();
		}
		self.leave_node(kind);
	}

	fn visit_accessor_property(&mut self, it: &AccessorProperty<'a>) {
		// (no browser has it yet: the check reads none of it)
		self.own_arguments.push(None);
		self.early.mute();
		walk::walk_accessor_property(self, it);
		self.early.unmute();
		self.own_arguments.pop();
	}

	fn visit_decorator(&mut self, it: &Decorator<'a>) {
		self.early.unshipped();
		self.early.mute();
		walk::walk_decorator(self, it);
		self.early.unmute();
	}

	fn visit_class_heritage(&mut self, it: &ClassHeritage<'a>) {
		// (`extends top` reads top)
		self.cx = Cx::default();
		self.visit_expression(&it.expression);
	}

	fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
		self.functions += 1;
		self.own_arguments.push(None);
		let saved = self.early.static_enter();
		walk::walk_static_block(self, it);
		self.early.static_leave(saved);
		self.own_arguments.pop();
		self.functions -= 1;
	}

	fn visit_statements(&mut self, it: &oxc::allocator::Vec<'a, Statement<'a>>) {
		for statement in it {
			if let Statement::ExpressionStatement(statement) = statement {
				self.statement_start = Some(statement.span.start);
				self.discarded = Some(unparen(&statement.expression).span());
			}
			self.visit_statement(statement);
		}
	}

	fn visit_with_statement(&mut self, it: &WithStatement<'a>) {
		// `with (parent) { postMessage(m) }`: the name resolves on the
		// window in the head, and the call posts to it from this realm. No
		// member is written that a read could be routed through, so a scope
		// goes inside the head's that answers that one name (access API
		// `scope` hands the head on and keeps the scope for `scoped`:
		// nothing when the head is no window of another realm). Only for a
		// body that says the name.
		self.early.with(it);
		if !self.rewriting
			|| !self.options.config.passes.post_message
			|| !refers_to(&it.body, "postMessage")
		{
			return walk::walk_with_statement(self, it);
		}
		let api = self.api();
		let object = it.object.span();
		let mut open = String::with_capacity(13 + api.len());
		open.push_str("with (");
		open.push_str(api);
		open.push_str(".scope(");
		self.replace(it.span.start, object.start, open);
		if matches!(it.object, Expression::SequenceExpression(_)) {
			// `with (a, b)`: one argument of the helper, not two
			self.wrap(object, "(".into(), ")".into());
		}
		self.operand(&it.object);
		// (the second head is evaluated as soon as the first is entered, by
		// a call no name of the first's object can stand in for)
		let mut mid = String::with_capacity(19 + api.len());
		mid.push_str(")) with (");
		mid.push_str(api);
		mid.push_str(".scoped()) ");
		self.replace(object.end, it.body.span().start, mid);
		self.cx = Cx::default();
		self.under(false, |walker| walker.visit_statement(&it.body));
	}

	fn visit_debugger_statement(&mut self, it: &DebuggerStatement) {
		// a proxied site's anti-debugging trap, not the user's breakpoint
		if self.rewriting && self.options.config.passes.strip_debugger {
			self.replace(it.span.start, it.span.end, ";".into());
		}
	}

	fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
		self.early.variable_declaration(it);
		let place = std::mem::take(&mut self.var_place);
		if self.rewriting
			&& !self.options.module
			&& it.kind == VariableDeclarationKind::Var
			&& self.functions == 0
		{
			self.var_location(it, place);
		}
		walk::walk_variable_declaration(self, it);
	}

	fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
		let Some(init) = it.init.as_ref().filter(|_| self.rewriting) else {
			return walk::walk_variable_declarator(self, it);
		};
		// `const { top: t } = o`: the pattern reads `o.top` without a member
		// expression to rewrite, so the source is wrapped and the reads
		// resolve through it (an array pattern's source is iterated, checked
		// first); a pattern whose source is a helper's value checks it
		// first, so an error names the page's expression
		let mut rests = Vec::new();
		let spec = self.binding_spec(&it.id, &mut rests);
		let api = self.api();
		let start = init.span().start;
		let text = || quote(self.slice(it.span));
		let source = || quote(self.slice(inner_span(init)));
		let wrapped = match (&it.id, &spec) {
			(_, Some(spec)) if iterates(spec) => {
				let mut head = self.head(start, "pattern");
				head.reserve(api.len() + 6);
				head.push_str(api);
				head.push_str(".iter(");
				let src = source();
				let sp = spec_text(spec, &|key| quote(key));
				let mut tail = String::with_capacity(15 + src.len() + sp.len());
				tail.push_str(", \"array\", ");
				tail.push_str(&src);
				tail.push_str("), ");
				tail.push_str(&sp);
				tail.push(')');
				Some((head, tail))
			}
			(_, Some(spec)) => {
				let sp = spec_text(spec, &|key| quote(key));
				let t = text();
				let mut tail = String::with_capacity(5 + sp.len() + t.len());
				tail.push_str(", ");
				tail.push_str(&sp);
				tail.push_str(", ");
				tail.push_str(&t);
				tail.push(')');
				Some((self.head(start, "pattern"), tail))
			}
			(BindingPattern::ArrayPattern(_), None) if self.shapes.prints_helper(init) => {
				let slice = self.slice(inner_span(init));
				let mut tail = String::with_capacity(slice.len() + 13);
				tail.push_str(", \"array\", \"");
				push_quoted(&mut tail, slice);
				tail.push_str("\")");
				Some((self.head(start, "iter"), tail))
			}
			(BindingPattern::ObjectPattern(_), None) if self.shapes.prints_helper(init) => {
				let slice = self.slice(it.span);
				let mut tail = String::with_capacity(slice.len() + 5);
				tail.push_str(", \"");
				push_quoted(&mut tail, slice);
				tail.push_str("\")");
				Some((self.head(start, "coerce"), tail))
			}
			_ => None,
		};
		let Some((before, after)) = wrapped else {
			return walk::walk_variable_declarator(self, it);
		};
		// (the pattern is visited too: its computed keys and its defaults
		// are the page's expressions)
		self.drop_rest_dots(&rests);
		self.visit_binding_pattern(&it.id);
		self.wrap(init.span(), before, after);
		self.operand(init);
	}

	fn visit_for_statement(&mut self, it: &ForStatement<'a>) {
		if matches!(it.init, Some(ForStatementInit::VariableDeclaration(_))) {
			self.var_place = VarPlace::ForInit;
		}
		let shadow_req = self.options.config.passes.cjs
			&& matches!(&it.init, Some(ForStatementInit::VariableDeclaration(d)) if var_decl_binds(d, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		let scoped = self.early.for_enter(it);
		self.early.loop_enter(&it.body);
		walk::walk_for_statement(self, it);
		self.early.loop_leave();
		self.early.scope_leave(scoped);
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
		let shadow_req = self.options.config.passes.cjs
			&& matches!(&it.left, ForStatementLeft::VariableDeclaration(d) if var_decl_binds(d, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		let scoped = self.early.for_each_enter(&it.left, false, false);
		self.early.loop_enter(&it.body);
		self.for_in(it);
		self.early.loop_leave();
		self.early.scope_leave(scoped);
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
		let shadow_req = self.options.config.passes.cjs
			&& matches!(&it.left, ForStatementLeft::VariableDeclaration(d) if var_decl_binds(d, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		let scoped = self.early.for_each_enter(&it.left, true, it.r#await);
		self.early.loop_enter(&it.body);
		self.for_of(it);
		self.early.loop_leave();
		self.early.scope_leave(scoped);
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_catch_clause(&mut self, it: &CatchClause<'a>) {
		let shadow_req = self.options.config.passes.cjs
			&& it.param.as_ref().is_some_and(|p| binding_pattern_binds(&p.pattern, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		self.early.catch_enter(it);
		self.catch(it);
		self.early.block_leave();
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_block_statement(&mut self, it: &BlockStatement<'a>) {
		let shadow_req = self.options.config.passes.cjs
			&& it.body.iter().any(|s| stmt_binds_lexical(s, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		self.early.block_enter();
		walk::walk_block_statement(self, it);
		self.early.block_leave();
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
		let kind = AstKind::IfStatement(self.alloc(it));
		self.enter_node(kind);
		self.visit_expression(&it.test);
		let scoped = self.early.branch_enter(&it.consequent);
		self.visit_statement(&it.consequent);
		self.early.branch_leave(scoped);
		if let Some(alternate) = &it.alternate {
			let scoped = self.early.branch_enter(alternate);
			self.visit_statement(alternate);
			self.early.branch_leave(scoped);
		}
		self.leave_node(kind);
	}

	fn visit_while_statement(&mut self, it: &WhileStatement<'a>) {
		self.early.loop_enter(&it.body);
		walk::walk_while_statement(self, it);
		self.early.loop_leave();
	}

	fn visit_do_while_statement(&mut self, it: &DoWhileStatement<'a>) {
		self.early.loop_enter(&it.body);
		walk::walk_do_while_statement(self, it);
		self.early.loop_leave();
	}

	fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
		let kind = AstKind::SwitchStatement(self.alloc(it));
		self.enter_node(kind);
		self.visit_expression(&it.discriminant);
		self.early.switch_enter();
		self.visit_switch_cases(&it.cases);
		self.early.switch_leave();
		self.leave_node(kind);
	}

	fn visit_labeled_statement(&mut self, it: &LabeledStatement<'a>) {
		let pushed = self.early.label_enter(it);
		walk::walk_labeled_statement(self, it);
		self.early.label_leave(pushed);
	}

	fn visit_break_statement(&mut self, it: &BreakStatement<'a>) {
		self.early.break_statement(it);
		walk::walk_break_statement(self, it);
	}

	fn visit_continue_statement(&mut self, it: &ContinueStatement<'a>) {
		self.early.continue_statement(it);
		walk::walk_continue_statement(self, it);
	}

	fn visit_return_statement(&mut self, it: &ReturnStatement<'a>) {
		self.early.return_statement();
		walk::walk_return_statement(self, it);
	}

	fn visit_program(&mut self, it: &Program<'a>) {
		let shadow_req = self.options.config.passes.cjs
			&& (it.body.iter().any(|s| stmt_binds_lexical(s, "require"))
				|| stmts_bind_var(&it.body, "require"));
		if shadow_req {
			self.require_shadowed += 1;
		}
		self.early.program_enter(it);
		walk::walk_program(self, it);
		self.early.program_leave();
		if shadow_req {
			self.require_shadowed -= 1;
		}
	}

	fn visit_directive(&mut self, _it: &Directive<'a>) {
		// (the check reads a body's directives where it enters the body)
	}

	fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
		// (reached where the walk does not rewrite: a rewritten read is
		// checked where it is rewritten)
		self.early.reference(it.name.as_str());
	}

	fn visit_binding_identifier(&mut self, it: &BindingIdentifier<'a>) {
		self.early.binding(it.name.as_str());
	}

	fn visit_private_identifier(&mut self, it: &PrivateIdentifier<'a>) {
		self.early.private_use(it.name.as_str());
	}

	fn visit_numeric_literal(&mut self, it: &NumericLiteral<'a>) {
		self.early.numeric(it);
	}

	fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
		self.early.string_literal(it);
	}

	fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
		self.early.unary(it);
		walk::walk_unary_expression(self, it);
	}

	fn visit_binary_expression(&mut self, it: &BinaryExpression<'a>) {
		self.early.binary(it);
		walk::walk_binary_expression(self, it);
	}

	fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
		if matches!(it.callee, Expression::Super(_)) {
			self.early.super_call();
			let kind = AstKind::CallExpression(self.alloc(it));
			self.enter_node(kind);
			self.visit_arguments(&it.arguments);
			self.leave_node(kind);
		} else {
			walk::walk_call_expression(self, it);
		}
	}

	fn visit_super(&mut self, _it: &Super) {
		self.early.super_property();
	}

	fn visit_await_expression(&mut self, it: &AwaitExpression<'a>) {
		self.early.operator();
		walk::walk_await_expression(self, it);
	}

	fn visit_yield_expression(&mut self, it: &YieldExpression<'a>) {
		self.early.operator();
		walk::walk_yield_expression(self, it);
	}

	fn visit_object_expression(&mut self, it: &ObjectExpression<'a>) {
		let around = self.early.object_enter();
		walk::walk_object_expression(self, it);
		self.early.object_leave(around);
	}

	fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
		self.early.import_expression(it);
		walk::walk_import_expression(self, it);
	}

	fn visit_reg_exp_literal(&mut self, it: &RegExpLiteral<'a>) {
		// (asked here, not of the parser: src/pattern.rs. Never muted: it is
		// the parse's question, wherever the literal stands)
		if !self.bad_pattern && !pattern::compiles(self.allocator, self.slice(it.span)) {
			self.bad_pattern = true;
		}
	}

	fn visit_export_named_declaration(&mut self, it: &ExportNamedDeclaration<'a>) {
		self.early.export_named(it);
		walk::walk_export_named_declaration(self, it);
	}

	fn visit_export_default_declaration(&mut self, it: &ExportDefaultDeclaration<'a>) {
		self.early.default_enter(it);
		walk::walk_export_default_declaration(self, it);
		self.early.default_leave();
	}


	fn visit_simple_assignment_target(&mut self, it: &SimpleAssignmentTarget<'a>) {
		// reached only for a pattern's target or a loop head's: a plain
		// assignment's and an update's are their expressions' to decide
		if self.rewriting {
			self.pattern_target(it);
		} else if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = it {
			self.early.assigned(id.name.as_str());
		} else {
			walk::walk_simple_assignment_target(self, it);
		}
	}

	fn visit_assignment_target_property_identifier(
		&mut self,
		it: &AssignmentTargetPropertyIdentifier<'a>,
	) {
		let name = it.binding.name.as_str();
		self.early.assigned(name);
		if self.rewriting
			&& self.options.config.passes.globals
			&& (name == "location" || name == "eval")
			&& self.shapes.routes(name)
		{
			// `({ location } = o)`: written out, with the reference
			let ref1 = self.ref1(0, name, self.slice(it.binding.span));
			let mut text = String::with_capacity(name.len() + 2 + ref1.len());
			text.push_str(name);
			text.push_str(": ");
			text.push_str(&ref1);
			self.replace(it.binding.span.start, it.binding.span.end, text);
		}
		if let Some(init) = &it.init {
			self.cx = Cx::default();
			self.under(false, |walker| walker.visit_expression(init));
		}
	}

	fn visit_export_specifier(&mut self, _it: &ExportSpecifier<'a>) {}

	fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
		self.early.import_declaration(it);
		if it.phase.is_some() {
			return self.decline(Decline::Shape);
		}
		self.route_source(&it.source, it.with_clause.as_deref());
	}

	fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
		if let Some(with) = &it.with_clause {
			self.early.with_clause(with);
		}
		self.route_source(&it.source, it.with_clause.as_deref());
	}

	fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
		if let Some(with) = &it.with_clause {
			self.early.with_clause(with);
		}
		self.route_source(&it.source, it.with_clause.as_deref());
	}
}
