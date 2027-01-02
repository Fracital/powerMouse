use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use js2wasm_cli::cli::{
	RunAction, VERSION, build_process_argv, check_syntax, help_text, parse_args,
};
use js2wasm_cli::node::tty;
use js2wasm_cli::repl::{PrintMode, emit_eval_result_mode, run_repl_with_options};
use js2wasm_cli::session::Session;

fn preload_modules(session: &mut Session, preloads: &[String]) -> Result<(), ExitCode> {
	let mut stdout = io::stdout();
	let mut stderr = io::stderr();
	for spec in preloads {
		let escaped = serde_json::to_string(spec).unwrap_or_else(|_| {
			let mut q = String::with_capacity(2 + spec.len());
			q.push('"');
			q.push_str(spec);
			q.push('"');
			q
		});
		let mut stmt = String::with_capacity(10 + escaped.len());
		stmt.push_str("require(");
		stmt.push_str(&escaped);
		stmt.push_str(");");
		let mut res = session.eval(&stmt, "[preload]");
		let _ = session.run_event_loop_with_output(
			64,
			&mut res.logs,
			&mut res.errors_out,
			&mut res.raw_stdout,
			&mut res.raw_stderr,
		);
		emit_eval_result_mode(&res, PrintMode::None, &mut stdout, &mut stderr);
		if let Some(code) = res.process_exit {
			return Err(ExitCode::from(code as u8));
		}
		if res.exit_code != 0 {
			return Err(ExitCode::from(res.exit_code as u8));
		}
	}
	Ok(())
}

fn read_all_stdin() -> Result<String, io::Error> {
	let mut buf = String::new();
	io::stdin().read_to_string(&mut buf)?;
	Ok(buf)
}

fn resolve_script_path(path: &Path) -> PathBuf {
	path.canonicalize().unwrap_or_else(|_| {
		if path.is_absolute() {
			path.to_path_buf()
		} else {
			std::env::current_dir()
				.unwrap_or_else(|_| PathBuf::from("."))
				.join(path)
		}
	})
}

fn main() -> ExitCode {
	let raw_args: Vec<String> = std::env::args().skip(1).collect();
	let node_opts = std::env::var("NODE_OPTIONS").ok();
	let stdin_is_tty = tty::isatty(0);

	let mut parsed = match parse_args(&raw_args, node_opts.as_deref(), stdin_is_tty) {
		Ok(p) => p,
		Err(e) => {
			eprintln!("{}", e.message);
			return ExitCode::from(e.exit_code as u8);
		}
	};

	// Backward-compatible `js2wasm run <file> [args...]` alias when `run` is not a file.
	if let RunAction::RunFile { ref path } = parsed.action {
		if path == Path::new("run") && !path.exists() && !parsed.script_args.is_empty() {
			let actual = PathBuf::from(parsed.script_args.remove(0));
			parsed.action = RunAction::RunFile { path: actual };
		}
	}

	match &parsed.action {
		RunAction::Version => {
			println!("{VERSION}");
			return ExitCode::SUCCESS;
		}
		RunAction::Help => {
			println!("{}", help_text());
			return ExitCode::SUCCESS;
		}
		RunAction::CheckFile { path } => {
			let src = match fs::read_to_string(path) {
				Ok(s) => s,
				Err(_) => {
					let resolved = resolve_script_path(path);
					eprintln!("Error: Cannot find module '{}'", resolved.display());
					return ExitCode::from(1);
				}
			};
			let filename = path.to_string_lossy();
			match check_syntax(&src, &filename, parsed.input_type) {
				Ok(()) => return ExitCode::SUCCESS,
				Err(msg) => {
					eprintln!("{msg}");
					return ExitCode::from(1);
				}
			}
		}
		RunAction::CheckStdin => {
			let src = match read_all_stdin() {
				Ok(s) => s,
				Err(e) => {
					eprintln!("Error: failed to read stdin: {e}");
					return ExitCode::from(1);
				}
			};
			match check_syntax(&src, "[stdin]", parsed.input_type) {
				Ok(()) => return ExitCode::SUCCESS,
				Err(msg) => {
					eprintln!("{msg}");
					return ExitCode::from(1);
				}
			}
		}
		_ => {}
	}

	let mut session = Session::create();
	let argv = build_process_argv(&parsed.action, &parsed.script_args);
	session.set_argv(argv);

	if let Err(code) = preload_modules(&mut session, &parsed.preloads) {
		return code;
	}

	let mut stdout = io::stdout();
	let mut stderr = io::stderr();

	match parsed.action {
		RunAction::Repl { force_interactive } => {
			let code = run_repl_with_options(&mut session, force_interactive);
			ExitCode::from(code as u8)
		}
		RunAction::Eval { code, print } => {
			let mut res = session.eval(&code, "[eval]");
			let _ = session.run_event_loop_with_output(
				64,
				&mut res.logs,
				&mut res.errors_out,
				&mut res.raw_stdout,
				&mut res.raw_stderr,
			);
			let mode = if print {
				PrintMode::EvalPrint
			} else {
				PrintMode::None
			};
			emit_eval_result_mode(&res, mode, &mut stdout, &mut stderr);
			ExitCode::from(res.exit_code as u8)
		}
		RunAction::RunStdin => {
			let src = match read_all_stdin() {
				Ok(s) => s,
				Err(e) => {
					eprintln!("Error: failed to read stdin: {e}");
					return ExitCode::from(1);
				}
			};
			if src.trim().is_empty() {
				return ExitCode::SUCCESS;
			}
			let mut res = session.eval(&src, "[stdin]");
			let _ = session.run_event_loop_with_output(
				64,
				&mut res.logs,
				&mut res.errors_out,
				&mut res.raw_stdout,
				&mut res.raw_stderr,
			);
			emit_eval_result_mode(&res, PrintMode::None, &mut stdout, &mut stderr);
			ExitCode::from(res.exit_code as u8)
		}
		RunAction::RunFile { path } => {
			let src = match fs::read_to_string(&path) {
				Ok(s) => s,
				Err(_) => {
					let resolved = resolve_script_path(&path);
					eprintln!("Error: Cannot find module '{}'", resolved.display());
					return ExitCode::from(1);
				}
			};
			let resolved = resolve_script_path(&path);
			if let Some(parent) = resolved.parent() {
				if !parent.as_os_str().is_empty() {
					session.set_base_dir(parent);
				}
			}
			let filename = resolved.to_string_lossy().into_owned();
			let mut res = session.eval(&src, &filename);
			let _ = session.run_event_loop_with_output(
				64,
				&mut res.logs,
				&mut res.errors_out,
				&mut res.raw_stdout,
				&mut res.raw_stderr,
			);
			emit_eval_result_mode(&res, PrintMode::None, &mut stdout, &mut stderr);
			ExitCode::from(res.exit_code as u8)
		}
		RunAction::Version | RunAction::Help | RunAction::CheckFile { .. } | RunAction::CheckStdin => {
			ExitCode::SUCCESS
		}
	}
}
