//! `node:readline` implementation.

use std::io::{self, Write};

use crate::value::JsVal;

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"cursorTo" => {
			let x = args.first().map(JsVal::as_i64).unwrap_or(0);
			let y = args.get(1).and_then(|v| match v {
				JsVal::Number(n) => Some(*n as i64),
				_ => None,
			});
			let mut out = io::stdout();
			if let Some(y) = y {
				let _ = write!(out, "\x1b[{};{}H", y + 1, x + 1);
			} else {
				let _ = write!(out, "\x1b[{}G", x + 1);
			}
			let _ = out.flush();
			Ok(JsVal::Bool(true))
		}
		"clearLine" => {
			let dir = args.first().map(JsVal::as_i64).unwrap_or(0);
			let code = match dir {
				-1 => "\x1b[1K",
				1 => "\x1b[0K",
				_ => "\x1b[2K",
			};
			let _ = write!(io::stdout(), "{code}");
			let _ = io::stdout().flush();
			Ok(JsVal::Bool(true))
		}
		"clearScreenDown" => {
			let _ = write!(io::stdout(), "\x1b[0J");
			let _ = io::stdout().flush();
			Ok(JsVal::Bool(true))
		}
		"moveCursor" => {
			let dx = args.first().map(JsVal::as_i64).unwrap_or(0);
			let dy = args.get(1).map(JsVal::as_i64).unwrap_or(0);
			let mut out = io::stdout();
			if dx > 0 {
				let _ = write!(out, "\x1b[{dx}C");
			} else if dx < 0 {
				let _ = write!(out, "\x1b[{}D", -dx);
			}
			if dy > 0 {
				let _ = write!(out, "\x1b[{dy}B");
			} else if dy < 0 {
				let _ = write!(out, "\x1b[{}A", -dy);
			}
			let _ = out.flush();
			Ok(JsVal::Bool(true))
		}
		other => Err(format!("TypeError: readline.{other} is not a function")),
	}
}
