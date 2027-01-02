//! Interactive Node-parity REPL in pure Rust with raw-mode termios line editing,
//! `~/.node_repl_history` persistence, OXC multiline detection, identifier and
//! path Tab completion, and Node dot-commands.

use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::parser::Parser;
use oxc::span::SourceType;

use crate::cli::{NODE_COMPAT_VERSION, VERSION};
use crate::node::tty;
use crate::session::{EvalResult, Session};
use crate::value::JsVal;

pub const PROMPT_PRIMARY: &str = "> ";
pub const PROMPT_CONT: &str = "... ";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrintMode {
	None,
	/// Node `-p` / `--print`: top-level strings print unquoted, other values use `util.inspect`.
	EvalPrint,
	/// Node REPL: all values print via `util.inspect` (strings quoted, arrays `[ 1, 2, 3 ]`, etc.).
	Repl,
}

/// Resolve the REPL history path matching Node (`NODE_REPL_HISTORY`, default `~/.node_repl_history`).
/// Returns `None` when `NODE_REPL_HISTORY` is explicitly set to an empty string (Node convention).
pub fn history_file_path() -> Option<PathBuf> {
	if let Ok(p) = std::env::var("NODE_REPL_HISTORY") {
		if p.is_empty() {
			return None;
		}
		return Some(PathBuf::from(p));
	}
	let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_owned());
	Some(PathBuf::from(home).join(".node_repl_history"))
}

pub fn load_history(path: &Path) -> Vec<String> {
	fs::read_to_string(path)
		.map(|s| s.lines().filter(|l| !l.is_empty()).map(str::to_owned).collect())
		.unwrap_or_default()
}

pub fn save_history(path: &Path, history: &[String]) {
	let start = history.len().saturating_sub(1000);
	let slice = &history[start..];
	if slice.is_empty() {
		return;
	}
	let cap = slice.iter().map(|l| l.len() + 1).sum::<usize>();
	let mut content = String::with_capacity(cap);
	for line in slice {
		content.push_str(line);
		content.push('\n');
	}
	if content.len() == 1 && content.as_bytes()[0] == b'\n' {
		return;
	}
	let _ = fs::write(path, content);
}

/// Returns true if `code` is syntactically incomplete and needs a continuation line (`... `).
pub fn is_incomplete_input(code: &str) -> bool {
	let trimmed = code.trim();
	if trimmed.is_empty() {
		return false;
	}
	let mut parens = 0i32;
	let mut braces = 0i32;
	let mut brackets = 0i32;
	let mut in_single = false;
	let mut in_double = false;
	let mut in_template = false;
	let mut in_line_comment = false;
	let mut in_block_comment = false;
	let mut escape = false;

	let bytes = trimmed.as_bytes();
	let mut i = 0usize;
	while i < bytes.len() {
		let ch = bytes[i];
		let next = bytes.get(i + 1).copied();
		if in_line_comment {
			if ch == b'\n' {
				in_line_comment = false;
			}
			i += 1;
			continue;
		}
		if in_block_comment {
			if ch == b'*' && next == Some(b'/') {
				in_block_comment = false;
				i += 2;
				continue;
			}
			i += 1;
			continue;
		}
		if escape {
			escape = false;
			i += 1;
			continue;
		}
		if (in_single || in_double || in_template) && ch == b'\\' {
			escape = true;
			i += 1;
			continue;
		}
		if in_single {
			if ch == b'\'' {
				in_single = false;
			}
			i += 1;
			continue;
		}
		if in_double {
			if ch == b'"' {
				in_double = false;
			}
			i += 1;
			continue;
		}
		if in_template {
			if ch == b'`' {
				in_template = false;
			}
			i += 1;
			continue;
		}
		if ch == b'/' && next == Some(b'/') {
			in_line_comment = true;
			i += 2;
			continue;
		}
		if ch == b'/' && next == Some(b'*') {
			in_block_comment = true;
			i += 2;
			continue;
		}
		match ch {
			b'\'' => in_single = true,
			b'"' => in_double = true,
			b'`' => in_template = true,
			b'(' => parens += 1,
			b')' => parens -= 1,
			b'{' => braces += 1,
			b'}' => braces -= 1,
			b'[' => brackets += 1,
			b']' => brackets -= 1,
			_ => {}
		}
		i += 1;
	}
	if in_single
		|| in_double
		|| in_template
		|| in_block_comment
		|| parens > 0
		|| braces > 0
		|| brackets > 0
	{
		return true;
	}
	let allocator = Allocator::default();
	let ret = Parser::new(&allocator, trimmed, SourceType::script()).parse();
	if !ret.diagnostics.is_empty() {
		let msg = ret.diagnostics[0].to_string();
		return msg.contains("Unexpected end") || msg.contains("Unterminated");
	}
	false
}

pub enum DotResult {
	Handled,
	Exit,
	NotDot,
}

pub fn handle_dot_command(
	line: &str,
	session: &mut Session,
	buffer: &mut String,
	history: &mut Vec<String>,
	out: &mut impl Write,
) -> DotResult {
	let trimmed = line.trim();
	if !trimmed.starts_with('.') {
		return DotResult::NotDot;
	}
	let mut parts = trimmed.splitn(2, char::is_whitespace);
	let cmd = parts.next().unwrap_or("");
	let arg = parts.next().map(str::trim).unwrap_or("");

	match cmd {
		".exit" => DotResult::Exit,
		".help" => {
			let _ = writeln!(
				out,
				".break    Sometimes you get stuck, this gets you out\n\
				 .clear    Alias for .break (and resets context)\n\
				 .editor   Enter editor mode (Ctrl+D to finish, Ctrl+C to cancel)\n\
				 .exit     Exit the REPL\n\
				 .help     Print this help message\n\
				 .history  Show command history\n\
				 .load     Load JS from a file into the REPL session\n\
				 .save     Save all evaluated commands in this REPL session to a file\n\
				 .use      Load a module into the REPL session (e.g. .use path)"
			);
			let _ = out.flush();
			DotResult::Handled
		}
		".break" => {
			buffer.clear();
			DotResult::Handled
		}
		".clear" => {
			buffer.clear();
			session.clear_user_globals();
			let _ = out.flush();
			DotResult::Handled
		}
		".history" => {
			for (i, h) in history.iter().rev().take(50).enumerate().rev() {
				let _ = writeln!(out, "{:>4}  {h}", i + 1);
			}
			let _ = out.flush();
			DotResult::Handled
		}
		".load" => {
			if arg.is_empty() {
				let _ = writeln!(out, "Missing filename");
			} else {
				match fs::read_to_string(arg) {
					Ok(content) => {
						let res = session.eval(&content, arg);
						emit_eval_result_mode(&res, PrintMode::Repl, out, &mut io::stderr());
					}
					Err(e) => {
						let _ = writeln!(out, "Failed to load: {arg}: {e}");
					}
				}
			}
			let _ = out.flush();
			DotResult::Handled
		}
		".save" => {
			if arg.is_empty() {
				let _ = writeln!(out, "Missing filename");
			} else {
				let cap = history.iter().map(|l| l.len() + 1).sum::<usize>();
				let mut content = String::with_capacity(cap.max(1));
				for line in history {
					content.push_str(line);
					content.push('\n');
				}
				if history.is_empty() {
					content.push('\n');
				}
				match fs::write(arg, content) {
					Ok(()) => {
						let _ = writeln!(out, "Session saved to: {arg}");
					}
					Err(e) => {
						let _ = writeln!(out, "Failed to save: {arg}: {e}");
					}
				}
			}
			let _ = out.flush();
			DotResult::Handled
		}
		".use" => {
			if arg.is_empty() {
				let _ = writeln!(out, "Usage: .use <module>");
			} else {
				let raw_name = arg.strip_prefix("node:").unwrap_or(arg);
				let ident: String = Path::new(raw_name)
					.file_stem()
					.and_then(|s| s.to_str())
					.unwrap_or(raw_name)
					.chars()
					.map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '$' { c } else { '_' })
					.collect();
				let ident = if ident.is_empty() || ident.chars().next().is_some_and(|c| c.is_ascii_digit()) {
					let mut s = String::with_capacity(1 + ident.len());
					s.push('_');
					s.push_str(&ident);
					s
				} else {
					ident
				};
				let escaped = serde_json::to_string(arg).unwrap_or_else(|_| {
					let mut q = String::with_capacity(2 + arg.len());
					q.push('"');
					q.push_str(arg);
					q.push('"');
					q
				});
				let mut stmt = String::with_capacity(19 + ident.len() + escaped.len());
				stmt.push_str("const ");
				stmt.push_str(&ident);
				stmt.push_str(" = require(");
				stmt.push_str(&escaped);
				stmt.push_str(");");
				let res = session.eval(&stmt, "REPL");
				if let Some(e) = &res.error {
					let _ = writeln!(out, "Failed to load module '{arg}': {e}");
				} else {
					let _ = writeln!(out, "Loaded '{arg}' as '{ident}'");
				}
			}
			let _ = out.flush();
			DotResult::Handled
		}
		".editor" => {
			let _ = writeln!(
				out,
				"// Entering editor mode (Ctrl+D to finish, Ctrl+C to cancel)"
			);
			let _ = out.flush();
			let ed = if tty::isatty(0) {
				read_editor_tty(out)
			} else {
				read_editor_plain()
			};
			if let Some(code) = ed {
				if !code.trim().is_empty() {
					let res = session.eval(&code, "REPL");
					let _ = session.run_event_loop(64);
					emit_eval_result_mode(&res, PrintMode::Repl, out, &mut io::stderr());
				}
			}
			DotResult::Handled
		}
		_ => {
			let _ = writeln!(out, "Invalid REPL keyword");
			let _ = out.flush();
			DotResult::Handled
		}
	}
}

fn read_editor_plain() -> Option<String> {
	let stdin = io::stdin();
	let mut ed = String::new();
	loop {
		let mut l = String::new();
		match stdin.lock().read_line(&mut l) {
			Ok(0) => return Some(ed),
			Ok(_) => {
				if l.trim() == ".break" {
					return None;
				}
				ed.push_str(&l);
			}
			Err(_) => return Some(ed),
		}
	}
}

#[cfg(not(unix))]
fn read_editor_tty(_out: &mut impl Write) -> Option<String> {
	read_editor_plain()
}

#[cfg(unix)]
fn read_editor_tty(out: &mut impl Write) -> Option<String> {
	let mut orig: libc::termios = unsafe { std::mem::zeroed() };
	if unsafe { libc::tcgetattr(0, &mut orig) } != 0 {
		return read_editor_plain();
	}
	let _guard = TermiosGuard(orig);
	let mut raw = orig;
	raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG);
	raw.c_iflag &= !(libc::IXON | libc::ICRNL);
	raw.c_cc[libc::VMIN] = 1;
	raw.c_cc[libc::VTIME] = 0;
	unsafe {
		libc::tcsetattr(0, libc::TCSADRAIN, &raw);
	}

	let mut stdin = io::stdin();
	let mut ed = String::new();
	let mut byte = [0u8; 1];
	loop {
		if stdin.read(&mut byte).ok() != Some(1) {
			let _ = write!(out, "\r\n");
			let _ = out.flush();
			return Some(ed);
		}
		match byte[0] {
			3 => {
				let _ = write!(out, "\r\n");
				let _ = out.flush();
				return None;
			}
			4 => {
				let _ = write!(out, "\r\n");
				let _ = out.flush();
				return Some(ed);
			}
			b'\r' | b'\n' => {
				ed.push('\n');
				let _ = write!(out, "\r\n");
				let _ = out.flush();
			}
			127 | 8 => {
				if let Some(ch) = ed.pop() {
					if ch != '\n' {
						let _ = write!(out, "\x08 \x08");
						let _ = out.flush();
					}
				}
			}
			b if b >= 32 || b == b'\t' => {
				let ch = b as char;
				ed.push(ch);
				let _ = write!(out, "{ch}");
				let _ = out.flush();
			}
			_ => {}
		}
	}
}

pub fn emit_eval_result(
	res: &EvalResult,
	print_value: bool,
	out: &mut impl Write,
	err: &mut impl Write,
) {
	let mode = if print_value {
		PrintMode::Repl
	} else {
		PrintMode::None
	};
	emit_eval_result_mode(res, mode, out, err);
}

pub fn emit_eval_result_mode(
	res: &EvalResult,
	mode: PrintMode,
	out: &mut impl Write,
	err: &mut impl Write,
) {
	if !res.raw_stdout.is_empty() {
		let _ = write!(out, "{}", res.raw_stdout);
	}
	for line in &res.logs {
		let _ = writeln!(out, "{line}");
	}
	if !res.raw_stderr.is_empty() {
		let _ = write!(err, "{}", res.raw_stderr);
	}
	for line in &res.errors_out {
		let _ = writeln!(err, "{line}");
	}
	if let Some(e) = &res.error {
		let _ = writeln!(err, "{e}");
	} else if res.process_exit.is_none() {
		match mode {
			PrintMode::None => {}
			PrintMode::EvalPrint => {
				let formatted = match &res.value {
					JsVal::Str(s) => s.clone(),
					other => other.inspect(2, 0),
				};
				let _ = writeln!(out, "{formatted}");
			}
			PrintMode::Repl => {
				let _ = writeln!(out, "{}", res.value.inspect(2, 0));
			}
		}
	}
	let _ = out.flush();
	let _ = err.flush();
}

pub fn run_repl(session: &mut Session) -> i32 {
	run_repl_with_options(session, false)
}

pub fn run_repl_with_options(session: &mut Session, force_interactive: bool) -> i32 {
	let is_tty = tty::isatty(0);
	let hist_path = history_file_path();
	let mut history = hist_path
		.as_deref()
		.map(load_history)
		.unwrap_or_default();
	let mut stdout = io::stdout();
	let mut stderr = io::stderr();

	if is_tty || force_interactive {
		let _ = writeln!(
			stdout,
			"Welcome to js2wasm {VERSION} (Node.js {NODE_COMPAT_VERSION}-compatible, Cranelift JIT)."
		);
		let _ = writeln!(stdout, "Type \".help\" for more information.");
		let _ = stdout.flush();
	}

	let mut buffer = String::new();
	let mut last_exit = 0i32;
	let mut ctrl_c_count = 0u8;

	loop {
		let prompt = if buffer.is_empty() {
			PROMPT_PRIMARY
		} else {
			PROMPT_CONT
		};
		let line = if is_tty {
			let user_globals: Vec<String> = session
				.snapshot_user_globals()
				.keys()
				.cloned()
				.collect();
			read_line_tty(prompt, &history, &user_globals)
		} else {
			read_line_plain(prompt, &mut stdout)
		};

		match line {
			ReadEvent::Eof => break,
			ReadEvent::Interrupt { had_input } => {
				if had_input || !buffer.is_empty() {
					buffer.clear();
					ctrl_c_count = 0;
					let _ = write!(stdout, "\r\n");
					let _ = stdout.flush();
					continue;
				}
				ctrl_c_count += 1;
				if ctrl_c_count >= 2 {
					let _ = write!(stdout, "\r\n");
					let _ = stdout.flush();
					break;
				}
				let _ = writeln!(
					stdout,
					"\n(To exit, press Ctrl+C again or Ctrl+D or type .exit)"
				);
				let _ = stdout.flush();
				continue;
			}
			ReadEvent::Line(l) => {
				ctrl_c_count = 0;
				let trimmed = l.trim();
				if buffer.is_empty() {
					match handle_dot_command(&l, session, &mut buffer, &mut history, &mut stdout) {
						DotResult::Exit => break,
						DotResult::Handled => continue,
						DotResult::NotDot => {}
					}
					if trimmed.is_empty() {
						continue;
					}
				} else if matches!(trimmed, ".break" | ".clear" | ".exit") {
					match handle_dot_command(&l, session, &mut buffer, &mut history, &mut stdout) {
						DotResult::Exit => break,
						DotResult::Handled => continue,
						DotResult::NotDot => {}
					}
				}
				if !buffer.is_empty() {
					buffer.push('\n');
				}
				buffer.push_str(&l);
				if is_incomplete_input(&buffer) {
					continue;
				}
				let code = std::mem::take(&mut buffer);
				if history.last().map(String::as_str) != Some(code.trim()) {
					history.push(code.trim().to_owned());
				}
				let mut res = session.eval(&code, "REPL");
				// Event-loop pump hook: drains microtasks and timers before printing the REPL
				// result so pending async work completes and settled Promises can be unwrapped here.
				let _ = session.run_event_loop_with_output(
					64,
					&mut res.logs,
					&mut res.errors_out,
					&mut res.raw_stdout,
					&mut res.raw_stderr,
				);
				emit_eval_result_mode(&res, PrintMode::Repl, &mut stdout, &mut stderr);
				if let Some(exit_code) = res.process_exit {
					last_exit = exit_code;
					break;
				}
				last_exit = res.exit_code;
			}
		}
	}

	if let Some(path) = &hist_path {
		save_history(path, &history);
	}
	last_exit
}

enum ReadEvent {
	Line(String),
	Interrupt { had_input: bool },
	Eof,
}

fn read_line_plain(prompt: &str, out: &mut impl Write) -> ReadEvent {
	let _ = write!(out, "{prompt}");
	let _ = out.flush();
	let mut line = String::new();
	match io::stdin().lock().read_line(&mut line) {
		Ok(0) => ReadEvent::Eof,
		Ok(_) => {
			if line.ends_with('\n') {
				line.pop();
				if line.ends_with('\r') {
					line.pop();
				}
			}
			ReadEvent::Line(line)
		}
		Err(_) => ReadEvent::Eof,
	}
}

#[cfg(unix)]
struct TermiosGuard(libc::termios);

#[cfg(unix)]
impl Drop for TermiosGuard {
	fn drop(&mut self) {
		unsafe {
			libc::tcsetattr(0, libc::TCSADRAIN, &self.0);
		}
	}
}

const DOT_COMMANDS: &[&str] = &[
	".break", ".clear", ".editor", ".exit", ".help", ".history", ".load", ".save", ".use",
];

const JS_IDENT_COMPLETIONS: &[&str] = &[
	"Array",
	"Boolean",
	"Buffer",
	"Date",
	"Error",
	"Function",
	"Infinity",
	"JSON",
	"Map",
	"Math",
	"NaN",
	"Number",
	"Object",
	"Promise",
	"RangeError",
	"ReferenceError",
	"RegExp",
	"Set",
	"String",
	"Symbol",
	"SyntaxError",
	"TypeError",
	"URL",
	"URLSearchParams",
	"async",
	"await",
	"class",
	"clearImmediate",
	"clearInterval",
	"clearTimeout",
	"console",
	"const",
	"false",
	"function",
	"global",
	"globalThis",
	"isFinite",
	"isNaN",
	"let",
	"null",
	"parseFloat",
	"parseInt",
	"performance",
	"process",
	"queueMicrotask",
	"require",
	"return",
	"setImmediate",
	"setInterval",
	"setTimeout",
	"true",
	"undefined",
	"var",
];

fn member_completions(obj: &str) -> &'static [&'static str] {
	match obj {
		"console" => &[
			"assert", "clear", "count", "countReset", "debug", "dir", "error", "group",
			"groupCollapsed", "groupEnd", "info", "log", "table", "time", "timeEnd", "timeLog",
			"trace", "warn",
		],
		"process" => &[
			"arch", "argv", "chdir", "cwd", "env", "execPath", "exit", "hrtime", "memoryUsage",
			"pid", "platform", "ppid", "stderr", "stdout", "title", "uptime", "version",
			"versions",
		],
		"Math" => &[
			"E", "LN2", "LN10", "PI", "SQRT2", "abs", "acos", "asin", "atan", "atan2", "cbrt",
			"ceil", "clz32", "cos", "exp", "floor", "fround", "hypot", "imul", "log", "log10",
			"log2", "max", "min", "pow", "random", "round", "sign", "sin", "sqrt", "tan", "trunc",
		],
		"JSON" => &["parse", "stringify"],
		"Object" => &[
			"assign", "create", "defineProperty", "entries", "freeze", "fromEntries",
			"getOwnPropertyNames", "getPrototypeOf", "hasOwn", "is", "keys", "values",
		],
		"Array" => &["from", "isArray", "of"],
		"Buffer" => &["alloc", "allocUnsafe", "byteLength", "compare", "concat", "from", "isBuffer"],
		_ => &[],
	}
}

fn complete_path(prefix: &str) -> Vec<String> {
	let (dir_str, file_prefix) = match prefix.rfind('/') {
		Some(idx) => (&prefix[..=idx], &prefix[idx + 1..]),
		None => ("", prefix),
	};
	let search_dir = if dir_str.is_empty() { "." } else { dir_str };
	let Ok(rd) = fs::read_dir(search_dir) else {
		return Vec::new();
	};
	let mut matches = Vec::new();
	for entry in rd.flatten() {
		let name = entry.file_name().to_string_lossy().into_owned();
		if name.starts_with(file_prefix) {
			let suffix = if entry.path().is_dir() { "/" } else { "" };
			let mut full = String::with_capacity(dir_str.len() + name.len() + suffix.len());
			full.push_str(dir_str);
			full.push_str(&name);
			full.push_str(suffix);
			matches.push(full);
		}
	}
	matches.sort();
	matches
}

fn longest_common_prefix(items: &[String]) -> String {
	let Some(first) = items.first() else {
		return String::new();
	};
	let mut prefix = first.clone();
	for item in &items[1..] {
		let mut len = 0usize;
		for (a, b) in prefix.chars().zip(item.chars()) {
			if a == b {
				len += a.len_utf8();
			} else {
				break;
			}
		}
		prefix.truncate(len);
		if prefix.is_empty() {
			break;
		}
	}
	prefix
}

/// Compute Tab completion candidates for the text before `cursor`.
/// Returns `(replace_start_byte, candidates)`.
pub fn compute_completions(before_cursor: &str, user_globals: &[String]) -> (usize, Vec<String>) {
	// 1. Path completion for `.load <path>` / `.save <path>` / `.use <path>`
	for kw in [".load ", ".save ", ".use "] {
		if let Some(rest) = before_cursor.strip_prefix(kw) {
			let start = kw.len();
			return (start, complete_path(rest));
		}
	}

	// 2. Dot commands at start of line
	if before_cursor.starts_with('.') && !before_cursor.contains(char::is_whitespace) {
		let matches: Vec<String> = DOT_COMMANDS
			.iter()
			.filter(|c| c.starts_with(before_cursor))
			.map(|s| (*s).to_owned())
			.collect();
		return (0, matches);
	}

	// 3. Quoted path completion (e.g. `require('./foo`)
	if let Some(qpos) = before_cursor.rfind(['\'', '"']) {
		let after_q = &before_cursor[qpos + 1..];
		if after_q.starts_with('.') || after_q.starts_with('/') {
			return (qpos + 1, complete_path(after_q));
		}
	}

	// 4. Member property completion (`obj.prop`)
	let token_start = before_cursor
		.rfind(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.'))
		.map(|i| i + 1)
		.unwrap_or(0);
	let token = &before_cursor[token_start..];
	if let Some(dot) = token.rfind('.') {
		let obj = &token[..dot];
		let prop_prefix = &token[dot + 1..];
		let props = member_completions(obj);
		let mut matches: Vec<String> = props
			.iter()
			.filter(|p| p.starts_with(prop_prefix))
			.map(|p| (*p).to_owned())
			.collect();
		matches.sort();
		matches.dedup();
		return (token_start + dot + 1, matches);
	}

	// 5. Identifier completion (session globals + JS builtins/keywords)
	let mut matches: Vec<String> = JS_IDENT_COMPLETIONS
		.iter()
		.filter(|id| id.starts_with(token))
		.map(|s| (*s).to_owned())
		.collect();
	for g in user_globals {
		if g.starts_with(token) {
			matches.push(g.clone());
		}
	}
	matches.sort();
	matches.dedup();
	(token_start, matches)
}

#[cfg(not(unix))]
fn read_line_tty(prompt: &str, _history: &[String], _user_globals: &[String]) -> ReadEvent {
	read_line_plain(prompt, &mut io::stdout())
}

#[cfg(unix)]
fn read_line_tty(prompt: &str, history: &[String], user_globals: &[String]) -> ReadEvent {
	let mut orig: libc::termios = unsafe { std::mem::zeroed() };
	if unsafe { libc::tcgetattr(0, &mut orig) } != 0 {
		return read_line_plain(prompt, &mut io::stdout());
	}
	let _guard = TermiosGuard(orig);
	let mut raw = orig;
	raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG);
	raw.c_iflag &= !(libc::IXON | libc::ICRNL);
	raw.c_cc[libc::VMIN] = 1;
	raw.c_cc[libc::VTIME] = 0;
	unsafe {
		libc::tcsetattr(0, libc::TCSADRAIN, &raw);
	}

	let mut stdout = io::stdout();
	let mut stdin = io::stdin();
	let mut buf = String::new();
	let mut cursor = 0usize;
	let mut hist_idx = history.len();
	let mut saved = String::new();

	let redraw = |out: &mut io::Stdout, buf: &str, cursor: usize| {
		let _ = write!(out, "\r\x1b[2K{prompt}{buf}");
		if cursor < buf.len() {
			let back = buf[cursor..].chars().count();
			let _ = write!(out, "\x1b[{back}D");
		}
		let _ = out.flush();
	};

	redraw(&mut stdout, &buf, cursor);

	let mut byte = [0u8; 1];
	loop {
		if stdin.read(&mut byte).ok() != Some(1) {
			return ReadEvent::Eof;
		}
		match byte[0] {
			b'\r' | b'\n' => {
				let _ = write!(stdout, "\r\n");
				let _ = stdout.flush();
				return ReadEvent::Line(buf);
			}
			3 => {
				return ReadEvent::Interrupt {
					had_input: !buf.is_empty(),
				};
			}
			4 => {
				if buf.is_empty() {
					let _ = write!(stdout, "\r\n");
					let _ = stdout.flush();
					return ReadEvent::Eof;
				}
				if cursor < buf.len() {
					let next = buf[cursor..]
						.chars()
						.next()
						.map(char::len_utf8)
						.unwrap_or(0);
					buf.drain(cursor..cursor + next);
					redraw(&mut stdout, &buf, cursor);
				}
			}
			12 => {
				let _ = write!(stdout, "\x1b[2J\x1b[H");
				redraw(&mut stdout, &buf, cursor);
			}
			1 => {
				cursor = 0;
				redraw(&mut stdout, &buf, cursor);
			}
			5 => {
				cursor = buf.len();
				redraw(&mut stdout, &buf, cursor);
			}
			11 => {
				buf.truncate(cursor);
				redraw(&mut stdout, &buf, cursor);
			}
			21 => {
				buf.drain(0..cursor);
				cursor = 0;
				redraw(&mut stdout, &buf, cursor);
			}
			23 => {
				// Ctrl+W: delete word backward
				let trimmed_len = buf[..cursor].trim_end().len();
				let word_start = buf[..trimmed_len]
					.rfind(char::is_whitespace)
					.map(|i| i + 1)
					.unwrap_or(0);
				buf.drain(word_start..cursor);
				cursor = word_start;
				redraw(&mut stdout, &buf, cursor);
			}
			127 | 8 => {
				if cursor > 0 {
					let prev = buf[..cursor]
						.chars()
						.next_back()
						.map(char::len_utf8)
						.unwrap_or(0);
					buf.drain(cursor - prev..cursor);
					cursor -= prev;
					redraw(&mut stdout, &buf, cursor);
				}
			}
			27 => {
				let mut seq = [0u8; 2];
				if stdin.read(&mut seq[0..1]).ok() == Some(1) && seq[0] == b'[' {
					if stdin.read(&mut seq[1..2]).ok() == Some(1) {
						match seq[1] {
							b'A' => {
								if hist_idx > 0 {
									if hist_idx == history.len() {
										saved = buf.clone();
									}
									hist_idx -= 1;
									buf = history[hist_idx].clone();
									cursor = buf.len();
									redraw(&mut stdout, &buf, cursor);
								}
							}
							b'B' => {
								if hist_idx < history.len() {
									hist_idx += 1;
									buf = if hist_idx == history.len() {
										saved.clone()
									} else {
										history[hist_idx].clone()
									};
									cursor = buf.len();
									redraw(&mut stdout, &buf, cursor);
								}
							}
							b'C' => {
								if cursor < buf.len() {
									let n = buf[cursor..]
										.chars()
										.next()
										.map(char::len_utf8)
										.unwrap_or(0);
									cursor += n;
									redraw(&mut stdout, &buf, cursor);
								}
							}
							b'D' => {
								if cursor > 0 {
									let n = buf[..cursor]
										.chars()
										.next_back()
										.map(char::len_utf8)
										.unwrap_or(0);
									cursor -= n;
									redraw(&mut stdout, &buf, cursor);
								}
							}
							b'H' => {
								cursor = 0;
								redraw(&mut stdout, &buf, cursor);
							}
							b'F' => {
								cursor = buf.len();
								redraw(&mut stdout, &buf, cursor);
							}
							b'3' => {
								let mut tilde = [0u8; 1];
								if stdin.read(&mut tilde).ok() == Some(1) && tilde[0] == b'~' {
									if cursor < buf.len() {
										let n = buf[cursor..]
											.chars()
											.next()
											.map(char::len_utf8)
											.unwrap_or(0);
										buf.drain(cursor..cursor + n);
										redraw(&mut stdout, &buf, cursor);
									}
								}
							}
							_ => {}
						}
					}
				}
			}
			b'\t' => {
				let (start, matches) = compute_completions(&buf[..cursor], user_globals);
				if matches.len() == 1 {
					buf.replace_range(start..cursor, &matches[0]);
					cursor = start + matches[0].len();
					redraw(&mut stdout, &buf, cursor);
				} else if matches.len() > 1 {
					let lcp = longest_common_prefix(&matches);
					if lcp.len() > cursor - start {
						buf.replace_range(start..cursor, &lcp);
						cursor = start + lcp.len();
						redraw(&mut stdout, &buf, cursor);
					} else {
						let _ = write!(stdout, "\r\n{}\r\n", matches.join("  "));
						redraw(&mut stdout, &buf, cursor);
					}
				}
			}
			b if b >= 32 => {
				let ch = b as char;
				buf.insert(cursor, ch);
				cursor += ch.len_utf8();
				redraw(&mut stdout, &buf, cursor);
			}
			_ => {}
		}
	}
}

/// Format a `JsVal` identically to the REPL printer.
pub fn format_repl_value(val: &JsVal) -> String {
	val.inspect(2, 0)
}
