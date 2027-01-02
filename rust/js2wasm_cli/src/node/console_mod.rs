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
	let mut out = String::with_capacity(args.len() * 12);
	for (i, v) in args.iter().enumerate() {
		if i > 0 {
			out.push(' ');
		}
		match v {
			JsVal::Str(s) => out.push_str(s),
			other => out.push_str(&other.inspect(2, 0)),
		}
	}
	out
}

pub fn call(method: &str, args: &[JsVal], out: &mut Vec<String>, err: &mut Vec<String>) -> Result<JsVal, String> {
	let depth = state().lock().unwrap().group_depth;
	let with_indent = |msg: String| -> String {
		if depth == 0 {
			return msg;
		}
		let mut s = String::with_capacity(depth * 2 + msg.len());
		for _ in 0..depth {
			s.push_str("  ");
		}
		s.push_str(&msg);
		s
	};
	match method {
		"log" | "info" | "debug" => {
			out.push(with_indent(format_console_args(args)));
			Ok(JsVal::Undefined)
		}
		"warn" | "error" => {
			err.push(with_indent(format_console_args(args)));
			Ok(JsVal::Undefined)
		}
		"trace" => {
			let msg = format_console_args(args);
			let mut line = String::with_capacity(depth * 2 + msg.len() + 24);
			for _ in 0..depth {
				line.push_str("  ");
			}
			line.push_str("Trace: ");
			line.push_str(&msg);
			line.push_str("\n    at <js2wasm>");
			err.push(line);
			Ok(JsVal::Undefined)
		}
		"dir" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			out.push(with_indent(v.inspect(4, 0)));
			Ok(JsVal::Undefined)
		}
		"table" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			out.push(with_indent(v.inspect(3, 0)));
			Ok(JsVal::Undefined)
		}
		"group" | "groupCollapsed" => {
			if !args.is_empty() {
				out.push(with_indent(format_console_args(args)));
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
				use std::fmt::Write as _;
				let mut line = String::with_capacity(indent.len() + label.len() + 24);
				line.push_str(&indent);
				line.push_str(&label);
				line.push_str(": ");
				let _ = write!(line, "{ms:.3}");
				line.push_str("ms");
				out.push(line);
			} else {
				let mut line = String::with_capacity(indent.len() + label.len() + 23);
				line.push_str(&indent);
				line.push_str("Timer '");
				line.push_str(&label);
				line.push_str("' does not exist");
				err.push(line);
			}
			Ok(JsVal::Undefined)
		}
		"count" => {
			let label = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "default".to_owned());
			let n = {
				let mut s = state().lock().unwrap();
				if let Some(entry) = s.counts.get_mut(&label) {
					*entry += 1;
					*entry
				} else {
					s.counts.insert(label.clone(), 1);
					1
				}
			};
			let mut line = String::with_capacity(depth * 2 + label.len() + 24);
			for _ in 0..depth {
				line.push_str("  ");
			}
			line.push_str(&label);
			line.push_str(": ");
			let mut buf = [0u8; 20];
			let mut pos = 20usize;
			let mut v = n;
			while v > 0 {
				pos -= 1;
				buf[pos] = b'0' + (v % 10) as u8;
				v /= 10;
			}
			// SAFETY: buf[pos..20] contains only ASCII digits.
			line.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..20]) });
			out.push(line);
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
				let mut line = String::with_capacity(indent.len() + msg.len() + 18);
				line.push_str(&indent);
				line.push_str("Assertion failed: ");
				line.push_str(&msg);
				err.push(line);
			}
			Ok(JsVal::Undefined)
		}
		"clear" => {
			out.push("\x1b[2J\x1b[H".to_owned());
			Ok(JsVal::Undefined)
		}
		other => Err(super::method_not_a_function("console", other)),
	}
}
