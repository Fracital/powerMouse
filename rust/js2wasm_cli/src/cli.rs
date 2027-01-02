//! Node.js-compatible CLI argument parser, `NODE_OPTIONS` tokenizer,
//! shebang stripper, syntax checker (`-c` / `--check`), and help text.

use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::parser::Parser;
use oxc::span::SourceType;

pub const VERSION: &str = concat!("v", env!("CARGO_PKG_VERSION"));
pub const NODE_COMPAT_VERSION: &str = "v24.22.3";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputType {
	CommonJs,
	Module,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunAction {
	Version,
	Help,
	Eval { code: String, print: bool },
	CheckFile { path: PathBuf },
	CheckStdin,
	RunFile { path: PathBuf },
	RunStdin,
	Repl { force_interactive: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCli {
	pub action: RunAction,
	pub preloads: Vec<String>,
	pub input_type: Option<InputType>,
	pub no_warnings: bool,
	pub trace_warnings: bool,
	pub script_args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliError {
	pub message: String,
	pub exit_code: i32,
}

impl CliError {
	pub fn bad_option(opt: &str) -> Self {
		let mut message = String::with_capacity(21 + opt.len());
		message.push_str("js2wasm: bad option: ");
		message.push_str(opt);
		Self {
			message,
			exit_code: 9,
		}
	}

	pub fn missing_arg(opt: &str) -> Self {
		let mut message = String::with_capacity(30 + opt.len());
		message.push_str("js2wasm: ");
		message.push_str(opt);
		message.push_str(" requires an argument");
		Self {
			message,
			exit_code: 9,
		}
	}

	pub fn custom(message: impl Into<String>, exit_code: i32) -> Self {
		Self {
			message: message.into(),
			exit_code,
		}
	}
}

/// Help text listing supported options in the same order as `node --help`.
pub fn help_text() -> String {
	format!(
		"Usage: js2wasm [options] [ script.js ] [arguments]\n\
		\n\
		Options:\n\
		  -                           script read from stdin (default if no\n\
		                              file name is provided, interactive mode\n\
		                              if a tty)\n\
		  --                          indicate the end of js2wasm options\n\
		  -c, --check                 syntax check script without executing\n\
		  -e, --eval=...              evaluate script\n\
		  --experimental-*            ignored experimental flags\n\
		  -h, --help                  print js2wasm command line options\n\
		  --input-type=...            set module type for string input\n\
		  -i, --interactive           always enter the REPL even if stdin\n\
		                              does not appear to be a terminal\n\
		  --no-warnings               silence all process warnings\n\
		  -p, --print [...]           evaluate script and print result\n\
		  -r, --require=...           CommonJS module to preload (option can\n\
		                              be specified multiple times)\n\
		  --trace-warnings            show stack traces on process warnings\n\
		  -v, --version               print js2wasm version\n\
		\n\
		Environment variables:\n\
		  NODE_OPTIONS                space-separated list of options\n\
		  NODE_REPL_HISTORY           path to the persistent REPL history file\n\
		\n\
		js2wasm {VERSION} (Node.js {NODE_COMPAT_VERSION}-compatible CLI & REPL)"
	)
}

/// Tokenize `NODE_OPTIONS` using shell-like whitespace and quote rules.
pub fn split_node_options(raw: &str) -> Result<Vec<String>, CliError> {
	let mut out = Vec::new();
	let mut cur = String::new();
	let mut in_single = false;
	let mut in_double = false;
	let mut escape = false;
	let mut has_token = false;

	for ch in raw.chars() {
		if escape {
			cur.push(ch);
			escape = false;
			has_token = true;
			continue;
		}
		if in_single {
			if ch == '\'' {
				in_single = false;
			} else {
				cur.push(ch);
			}
			continue;
		}
		if in_double {
			match ch {
				'\\' => escape = true,
				'"' => in_double = false,
				_ => cur.push(ch),
			}
			continue;
		}
		match ch {
			'\\' => {
				escape = true;
				has_token = true;
			}
			'\'' => {
				in_single = true;
				has_token = true;
			}
			'"' => {
				in_double = true;
				has_token = true;
			}
			c if c.is_ascii_whitespace() => {
				if has_token {
					out.push(std::mem::take(&mut cur));
					has_token = false;
				}
			}
			c => {
				cur.push(c);
				has_token = true;
			}
		}
	}

	if in_single || in_double {
		return Err(CliError::custom(
			"js2wasm: invalid value for NODE_OPTIONS (unterminated quote)",
			9,
		));
	}
	if escape {
		cur.push('\\');
	}
	if has_token {
		out.push(cur);
	}
	Ok(out)
}

fn parse_input_type(val: &str) -> Result<InputType, CliError> {
	match val {
		"commonjs" => Ok(InputType::CommonJs),
		"module" => Ok(InputType::Module),
		other => {
			let mut msg = String::with_capacity(60 + other.len());
			msg.push_str("js2wasm: --input-type must be \"module\" or \"commonjs\", got \"");
			msg.push_str(other);
			msg.push('"');
			Err(CliError::custom(msg, 9))
		}
	}
}

fn is_ignored_compat_flag(flag: &str) -> bool {
	flag.starts_with("--experimental-")
		|| flag == "--no-deprecation"
		|| flag == "--throw-deprecation"
		|| flag == "--trace-deprecation"
		|| flag == "--trace-uncaught"
		|| flag == "--inspect"
		|| flag.starts_with("--inspect=")
		|| flag == "--inspect-brk"
		|| flag.starts_with("--inspect-brk=")
		|| flag.starts_with("--max-old-space-size=")
		|| flag == "--enable-source-maps"
		|| flag == "--pending-deprecation"
}

fn parse_node_options_into(
	env_tokens: &[String],
	preloads: &mut Vec<String>,
	input_type: &mut Option<InputType>,
	no_warnings: &mut bool,
	trace_warnings: &mut bool,
) -> Result<(), CliError> {
	let mut i = 0usize;
	while i < env_tokens.len() {
		let tok = &env_tokens[i];
		if tok == "--no-warnings" {
			*no_warnings = true;
		} else if tok == "--trace-warnings" {
			*trace_warnings = true;
		} else if let Some(val) = tok.strip_prefix("--input-type=") {
			*input_type = Some(parse_input_type(val)?);
		} else if tok == "--input-type" {
			i += 1;
			let val = env_tokens.get(i).ok_or_else(|| CliError::missing_arg("--input-type"))?;
			*input_type = Some(parse_input_type(val)?);
		} else if let Some(val) = tok.strip_prefix("--require=") {
			if val.is_empty() {
				return Err(CliError::missing_arg("--require"));
			}
			preloads.push(val.to_owned());
		} else if tok == "-r" || tok == "--require" {
			i += 1;
			let val = env_tokens.get(i).ok_or_else(|| CliError::missing_arg(tok))?;
			preloads.push(val.clone());
		} else if is_ignored_compat_flag(tok) {
			// Accepted and ignored for Node compatibility
		} else if matches!(
			tok.as_str(),
			"-e" | "--eval" | "-p" | "--print" | "-c" | "--check" | "-i" | "--interactive" | "-h" | "--help" | "-v" | "--version" | "--" | "-"
		) || tok.starts_with("--eval=")
			|| tok.starts_with("--print=")
		{
			let mut msg = String::with_capacity(40 + tok.len());
			msg.push_str("js2wasm: ");
			msg.push_str(tok);
			msg.push_str(" is not allowed in NODE_OPTIONS");
			return Err(CliError::custom(msg, 9));
		} else if tok.starts_with('-') {
			return Err(CliError::bad_option(tok));
		} else {
			let mut msg = String::with_capacity(40 + tok.len());
			msg.push_str("js2wasm: ");
			msg.push_str(tok);
			msg.push_str(" is not allowed in NODE_OPTIONS");
			return Err(CliError::custom(msg, 9));
		}
		i += 1;
	}
	Ok(())
}

/// Parse `NODE_OPTIONS` + CLI arguments (excluding argv[0]) using Node.js rules.
pub fn parse_args(
	raw_args: &[String],
	node_options_env: Option<&str>,
	stdin_is_tty: bool,
) -> Result<ParsedCli, CliError> {
	let mut preloads = Vec::new();
	let mut input_type = None;
	let mut no_warnings = false;
	let mut trace_warnings = false;

	if let Some(env_str) = node_options_env {
		if !env_str.trim().is_empty() {
			let env_tokens = split_node_options(env_str)?;
			parse_node_options_into(
				&env_tokens,
				&mut preloads,
				&mut input_type,
				&mut no_warnings,
				&mut trace_warnings,
			)?;
		}
	}

	let mut show_version = false;
	let mut show_help = false;
	let mut check_only = false;
	let mut interactive = false;
	let mut eval_code: Option<String> = None;
	let mut print_eval = false;
	let mut explicit_stdin = false;
	let mut script_path: Option<PathBuf> = None;
	let mut script_args: Vec<String> = Vec::new();

	let mut i = 0usize;
	while i < raw_args.len() {
		let arg = &raw_args[i];

		if arg == "--" {
			i += 1;
			if eval_code.is_none() && !explicit_stdin && script_path.is_none() {
				if let Some(first) = raw_args.get(i) {
					script_path = Some(PathBuf::from(first));
					i += 1;
				}
			}
			while i < raw_args.len() {
				script_args.push(raw_args[i].clone());
				i += 1;
			}
			break;
		}

		if arg == "-" {
			explicit_stdin = true;
			i += 1;
			while i < raw_args.len() {
				script_args.push(raw_args[i].clone());
				i += 1;
			}
			break;
		}

		if !arg.starts_with('-') {
			// Once we have -e / -p, trailing positional args become script_args (matching Node).
			if eval_code.is_some() {
				while i < raw_args.len() {
					script_args.push(raw_args[i].clone());
					i += 1;
				}
				break;
			}
			script_path = Some(PathBuf::from(arg));
			i += 1;
			while i < raw_args.len() {
				script_args.push(raw_args[i].clone());
				i += 1;
			}
			break;
		}

		// Long flags
		if arg.starts_with("--") {
			if arg == "--version" {
				show_version = true;
			} else if arg == "--help" {
				show_help = true;
			} else if arg == "--check" {
				check_only = true;
			} else if arg == "--interactive" {
				interactive = true;
			} else if arg == "--no-warnings" {
				no_warnings = true;
			} else if arg == "--trace-warnings" {
				trace_warnings = true;
			} else if let Some(val) = arg.strip_prefix("--eval=") {
				eval_code = Some(val.to_owned());
			} else if arg == "--eval" {
				i += 1;
				let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("--eval"))?;
				eval_code = Some(val.clone());
			} else if let Some(val) = arg.strip_prefix("--print=") {
				eval_code = Some(val.to_owned());
				print_eval = true;
			} else if arg == "--print" {
				print_eval = true;
				let next_is_flag = raw_args
					.get(i + 1)
					.is_some_and(|next| next.starts_with('-') && next != "-");
				if !next_is_flag && eval_code.is_none() {
					if let Some(val) = raw_args.get(i + 1) {
						i += 1;
						eval_code = Some(val.clone());
					} else {
						return Err(CliError::missing_arg("--print"));
					}
				}
			} else if let Some(val) = arg.strip_prefix("--require=") {
				if val.is_empty() {
					return Err(CliError::missing_arg("--require"));
				}
				preloads.push(val.to_owned());
			} else if arg == "--require" {
				i += 1;
				let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("--require"))?;
				preloads.push(val.clone());
			} else if let Some(val) = arg.strip_prefix("--input-type=") {
				input_type = Some(parse_input_type(val)?);
			} else if arg == "--input-type" {
				i += 1;
				let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("--input-type"))?;
				input_type = Some(parse_input_type(val)?);
			} else if is_ignored_compat_flag(arg) {
				// Ignored for Node compatibility
			} else {
				return Err(CliError::bad_option(arg));
			}
			i += 1;
			continue;
		}

		// Short flags (supporting combined clusters like -pe, -ep, -ci)
		let tail = &arg[1..];
		let mut iter = tail.char_indices();
		while let Some((idx, ch)) = iter.next() {
			let after = idx + ch.len_utf8();
			match ch {
				'v' => show_version = true,
				'h' => show_help = true,
				'c' => check_only = true,
				'i' => interactive = true,
				'e' => {
					if after < tail.len() {
						eval_code = Some(tail[after..].to_owned());
						break;
					}
					i += 1;
					let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("-e"))?;
					eval_code = Some(val.clone());
				}
				'p' => {
					print_eval = true;
					// Allow `-pe <code>` where `e` immediately follows `p`
					if tail[after..].starts_with('e') {
						let e_after = after + 1;
						if e_after < tail.len() {
							eval_code = Some(tail[e_after..].to_owned());
							break;
						}
						let _ = iter.next();
						i += 1;
						let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("-e"))?;
						eval_code = Some(val.clone());
					} else if after == tail.len() {
						// In Node, `-p -e "expr"` lets `-e` supply the code, while `-p "expr"`
						// takes the next non-flag argument as the code.
						let next_is_flag = raw_args
							.get(i + 1)
							.is_some_and(|next| next.starts_with('-') && next != "-");
						if !next_is_flag && eval_code.is_none() {
							if let Some(val) = raw_args.get(i + 1) {
								i += 1;
								eval_code = Some(val.clone());
							} else {
								return Err(CliError::missing_arg("-p"));
							}
						}
					}
				}
				'r' => {
					if after < tail.len() {
						preloads.push(tail[after..].to_owned());
						break;
					}
					i += 1;
					let val = raw_args.get(i).ok_or_else(|| CliError::missing_arg("-r"))?;
					preloads.push(val.clone());
				}
				_ => {
					let mut buf = [0u8; 5];
					buf[0] = b'-';
					let n = ch.encode_utf8(&mut buf[1..]).len();
					let opt = std::str::from_utf8(&buf[..1 + n]).unwrap();
					return Err(CliError::bad_option(opt));
				}
			}
		}
		i += 1;
	}

	if show_help {
		return Ok(ParsedCli {
			action: RunAction::Help,
			preloads,
			input_type,
			no_warnings,
			trace_warnings,
			script_args,
		});
	}
	if show_version {
		return Ok(ParsedCli {
			action: RunAction::Version,
			preloads,
			input_type,
			no_warnings,
			trace_warnings,
			script_args,
		});
	}

	if check_only && eval_code.is_some() {
		return Err(CliError::custom(
			"js2wasm: either --check or --eval can be used, not both",
			9,
		));
	}

	let action = if let Some(code) = eval_code {
		RunAction::Eval {
			code,
			print: print_eval,
		}
	} else if check_only {
		if let Some(path) = script_path {
			RunAction::CheckFile { path }
		} else {
			RunAction::CheckStdin
		}
	} else if interactive {
		RunAction::Repl {
			force_interactive: true,
		}
	} else if explicit_stdin {
		RunAction::RunStdin
	} else if let Some(path) = script_path {
		RunAction::RunFile { path }
	} else if stdin_is_tty {
		RunAction::Repl {
			force_interactive: false,
		}
	} else {
		RunAction::RunStdin
	};

	Ok(ParsedCli {
		action,
		preloads,
		input_type,
		no_warnings,
		trace_warnings,
		script_args,
	})
}

/// Strip a leading `#!...` shebang line while preserving line numbers.
pub fn strip_shebang(source: &str) -> String {
	if let Some(rest) = source.strip_prefix("#!") {
		if let Some(nl) = rest.find('\n') {
			let mut out = String::with_capacity(source.len());
			out.push_str("//");
			out.push_str(&rest[..nl]);
			out.push_str(&rest[nl..]);
			return out;
		}
		let mut out = String::with_capacity(2 + rest.len());
		out.push_str("//");
		out.push_str(rest);
		return out;
	}
	source.to_owned()
}

/// Build Node-shaped `process.argv`.
pub fn build_process_argv(action: &RunAction, script_args: &[String]) -> Vec<String> {
	let exe = std::env::current_exe()
		.map(|p| p.to_string_lossy().into_owned())
		.or_else(|_| std::env::args().next().ok_or(()))
		.unwrap_or_else(|_| "js2wasm".to_owned());

	let mut argv = Vec::with_capacity(2 + script_args.len());
	argv.push(exe);
	match action {
		RunAction::RunFile { path } | RunAction::CheckFile { path } => {
			let resolved = path
				.canonicalize()
				.unwrap_or_else(|_| {
					if path.is_absolute() {
						path.clone()
					} else {
						std::env::current_dir()
							.unwrap_or_else(|_| PathBuf::from("."))
							.join(path)
					}
				});
			argv.push(resolved.to_string_lossy().into_owned());
		}
		RunAction::Eval { .. }
		| RunAction::RunStdin
		| RunAction::CheckStdin
		| RunAction::Repl { .. }
		| RunAction::Version
		| RunAction::Help => {}
	}
	argv.extend(script_args.iter().cloned());
	argv
}

/// Syntax-check a JavaScript source string using OXC without executing it.
pub fn check_syntax(source: &str, filename: &str, input_type: Option<InputType>) -> Result<(), String> {
	let cleaned = strip_shebang(source);
	let source_type = match input_type {
		Some(InputType::Module) => SourceType::mjs(),
		Some(InputType::CommonJs) => SourceType::cjs(),
		None => {
			if Path::new(filename)
				.extension()
				.and_then(|e| e.to_str())
				.is_some_and(|e| e.eq_ignore_ascii_case("mjs"))
			{
				SourceType::mjs()
			} else {
				SourceType::script()
			}
		}
	};

	let allocator = Allocator::default();
	let ret = Parser::new(&allocator, &cleaned, source_type).parse();
	if ret.diagnostics.is_empty() {
		return Ok(());
	}

	let diag = &ret.diagnostics[0];
	let msg = diag.message.to_string();
	let (line_no, col_no, line_text) = if let Some(first) = diag.labels.first() {
		offset_to_line_col(&cleaned, first.offset() as usize)
	} else {
		(1, 1, cleaned.lines().next().unwrap_or("").to_owned())
	};

	use std::fmt::Write as _;
	let pad = col_no.saturating_sub(1);
	let mut out = String::with_capacity(
		filename.len() * 2 + line_text.len() + pad + msg.len() + VERSION.len() + 64,
	);
	out.push_str(filename);
	out.push(':');
	let _ = write!(out, "{line_no}");
	out.push('\n');
	out.push_str(&line_text);
	out.push('\n');
	for _ in 0..pad {
		out.push(' ');
	}
	out.push_str("^\n\nSyntaxError: ");
	out.push_str(&msg);
	out.push_str("\n    at ");
	out.push_str(filename);
	out.push(':');
	let _ = write!(out, "{line_no}:{col_no}");
	out.push_str("\n\njs2wasm ");
	out.push_str(VERSION);
	Err(out)
}

fn offset_to_line_col(source: &str, offset: usize) -> (usize, usize, String) {
	let clamped = offset.min(source.len());
	let prefix = &source[..clamped];
	let line_no = prefix.bytes().filter(|&b| b == b'\n').count() + 1;
	let line_start = prefix.rfind('\n').map(|p| p + 1).unwrap_or(0);
	let col_no = source[line_start..clamped].chars().count() + 1;
	let line_end = source[line_start..]
		.find('\n')
		.map(|p| line_start + p)
		.unwrap_or(source.len());
	let line_text = source[line_start..line_end].trim_end_matches('\r').to_owned();
	(line_no, col_no, line_text)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn s(items: &[&str]) -> Vec<String> {
		items.iter().map(|x| (*x).to_owned()).collect()
	}

	#[test]
	fn parses_version_and_help() {
		let v = parse_args(&s(&["-v"]), None, false).unwrap();
		assert_eq!(v.action, RunAction::Version);
		let h = parse_args(&s(&["--help"]), None, false).unwrap();
		assert_eq!(h.action, RunAction::Help);
	}

	#[test]
	fn parses_eval_and_print_with_args() {
		let e = parse_args(&s(&["-e", "1+1", "--", "a", "b"]), None, false).unwrap();
		assert_eq!(
			e.action,
			RunAction::Eval {
				code: "1+1".to_owned(),
				print: false
			}
		);
		assert_eq!(e.script_args, s(&["a", "b"]));

		let p = parse_args(&s(&["-p", "2+2"]), None, false).unwrap();
		assert_eq!(
			p.action,
			RunAction::Eval {
				code: "2+2".to_owned(),
				print: true
			}
		);

		let pe = parse_args(&s(&["-pe", "3+3"]), None, false).unwrap();
		assert_eq!(
			pe.action,
			RunAction::Eval {
				code: "3+3".to_owned(),
				print: true
			}
		);

		let p_then_e = parse_args(&s(&["-p", "-e", "'abcd'.length"]), None, false).unwrap();
		assert_eq!(
			p_then_e.action,
			RunAction::Eval {
				code: "'abcd'.length".to_owned(),
				print: true
			}
		);

		let e_then_p = parse_args(&s(&["-e", "'abcd'.length", "-p"]), None, false).unwrap();
		assert_eq!(
			e_then_p.action,
			RunAction::Eval {
				code: "'abcd'.length".to_owned(),
				print: true
			}
		);
	}

	#[test]
	fn rejects_unknown_flags_and_check_plus_eval() {
		let bad = parse_args(&s(&["--not-a-real-flag"]), None, false).unwrap_err();
		assert_eq!(bad.exit_code, 9);
		assert!(bad.message.contains("bad option"));

		let both = parse_args(&s(&["-c", "-e", "1+1"]), None, false).unwrap_err();
		assert_eq!(both.exit_code, 9);
		assert!(both.message.contains("either --check or --eval"));
	}

	#[test]
	fn parses_node_options_and_rejects_disallowed() {
		let ok = parse_args(
			&s(&["script.js", "arg1"]),
			Some("--no-warnings -r ./preload.js --input-type=module"),
			false,
		)
		.unwrap();
		assert!(ok.no_warnings);
		assert_eq!(ok.preloads, s(&["./preload.js"]));
		assert_eq!(ok.input_type, Some(InputType::Module));
		assert_eq!(ok.script_args, s(&["arg1"]));

		let disallowed = parse_args(&s(&[]), Some("-e 1+1"), false).unwrap_err();
		assert_eq!(disallowed.exit_code, 9);
	}

	#[test]
	fn stdin_vs_tty_default_and_interactive_flag() {
		let tty = parse_args(&s(&[]), None, true).unwrap();
		assert_eq!(
			tty.action,
			RunAction::Repl {
				force_interactive: false
			}
		);

		let piped = parse_args(&s(&[]), None, false).unwrap();
		assert_eq!(piped.action, RunAction::RunStdin);

		let forced = parse_args(&s(&["-i"]), None, false).unwrap();
		assert_eq!(
			forced.action,
			RunAction::Repl {
				force_interactive: true
			}
		);
	}

	#[test]
	fn strips_shebang_and_checks_syntax() {
		let stripped = strip_shebang("#!/usr/bin/env node\nconsole.log(1);\n");
		assert!(stripped.starts_with("//"));
		assert!(check_syntax(&stripped, "t.js", None).is_ok());
		let err = check_syntax("const x = ;", "bad.js", None).unwrap_err();
		assert!(err.contains("SyntaxError:"));
		assert!(err.contains("bad.js:1"));
	}
}
