//! `console` implementation matching Node formatting for log/info/warn/error/
//! debug/trace/time/timeEnd/count/countReset/group/groupEnd/assert/dir/table.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use crate::value::JsVal;

#[derive(Default)]
struct ConsoleState {
	timers: HashMap<String, Instant>,
	counts: HashMap<String, u64>,
	group_depth: usize,
}

static STATE: OnceLock<Mutex<ConsoleState>> = OnceLock::new();

fn state() -> &'static Mutex<ConsoleState> {
	STATE.get_or_init(|| Mutex::new(ConsoleState::default()))
}

pub fn format_console_args(args: &[JsVal]) -> String {
	if args.is_empty() {
		return String::new();
	}
	if matches!(args.first(), Some(JsVal::Str(_))) {
		return crate::node::util::format(args);
	}
	args.iter()
		.map(|v| match v {
			JsVal::Str(s) => s.clone(),
			other => other.inspect(2, 0),
		})
		.collect::<Vec<_>>()
		.join(" ")
}

pub fn call(method: &str, args: &[JsVal], out: &mut Vec<String>, err: &mut Vec<String>) -> Result<JsVal, String> {
	let indent = {
		let s = state().lock().unwrap();
		"  ".repeat(s.group_depth)
	};
	match method {
		"log" | "info" | "debug" => {
			out.push(format!("{indent}{}", format_console_args(args)));
			Ok(JsVal::Undefined)
		}
		"warn" | "error" => {
			err.push(format!("{indent}{}", format_console_args(args)));
			Ok(JsVal::Undefined)
		}
		"trace" => {
			let msg = format_console_args(args);
			err.push(format!("{indent}Trace: {msg}\n    at <js2wasm>"));
			Ok(JsVal::Undefined)
		}
		"dir" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			out.push(format!("{indent}{}", v.inspect(4, 0)));
			Ok(JsVal::Undefined)
		}
		"table" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			out.push(format!("{indent}{}", v.inspect(3, 0)));
			Ok(JsVal::Undefined)
		}
		"group" | "groupCollapsed" => {
			if !args.is_empty() {
				out.push(format!("{indent}{}", format_console_args(args)));
			}
			state().lock().unwrap().group_depth += 1;
			Ok(JsVal::Undefined)
		}
		"groupEnd" => {
			let mut s = state().lock().unwrap();
			s.group_depth = s.group_depth.saturating_sub(1);
			Ok(JsVal::Undefined)
		}
		"time" => {
			let label = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "default".to_owned());
			state().lock().unwrap().timers.insert(label, Instant::now());
			Ok(JsVal::Undefined)
		}
		"timeLog" | "timeEnd" => {
			let label = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "default".to_owned());
			let elapsed = {
				let mut s = state().lock().unwrap();
				if method == "timeEnd" {
					s.timers.remove(&label).map(|t| t.elapsed().as_secs_f64() * 1000.0)
				} else {
					s.timers.get(&label).map(|t| t.elapsed().as_secs_f64() * 1000.0)
				}
			};
			if let Some(ms) = elapsed {
				out.push(format!("{indent}{label}: {ms:.3}ms"));
			} else {
				err.push(format!("{indent}Timer '{label}' does not exist"));
			}
			Ok(JsVal::Undefined)
		}
		"count" => {
			let label = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "default".to_owned());
			let n = {
				let mut s = state().lock().unwrap();
				let entry = s.counts.entry(label.clone()).or_insert(0);
				*entry += 1;
				*entry
			};
			out.push(format!("{indent}{label}: {n}"));
			Ok(JsVal::Undefined)
		}
		"countReset" => {
			let label = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "default".to_owned());
			state().lock().unwrap().counts.remove(&label);
			Ok(JsVal::Undefined)
		}
		"assert" => {
			let cond = args.first().cloned().unwrap_or(JsVal::Undefined);
			if !cond.is_truthy() {
				let rest = if args.len() > 1 { &args[1..] } else { &[] };
				let msg = if rest.is_empty() {
					"console.assert".to_owned()
				} else {
					format_console_args(rest)
				};
				err.push(format!("{indent}Assertion failed: {msg}"));
			}
			Ok(JsVal::Undefined)
		}
		"clear" => {
			out.push("\x1b[2J\x1b[H".to_owned());
			Ok(JsVal::Undefined)
		}
		other => Err(format!("TypeError: console.{other} is not a function")),
	}
}
