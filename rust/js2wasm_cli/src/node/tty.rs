//! `node:tty` implementation backed by `libc::isatty`.

use crate::value::JsVal;

pub fn isatty(fd: i32) -> bool {
	if fd < 0 {
		return false;
	}
	unsafe { libc::isatty(fd) != 0 }
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"isatty" => {
			let fd = args.first().map(JsVal::as_i64).unwrap_or(-1) as i32;
			Ok(JsVal::Bool(isatty(fd)))
		}
		other => Err(format!("TypeError: tty.{other} is not a function")),
	}
}
