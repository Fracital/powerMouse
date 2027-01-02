//! `node:util` implementation: `inspect`, `format`, `isDeepStrictEqual`,
//! `types`, `TextEncoder`, `TextDecoder`.

use crate::value::JsVal;

pub fn inspect(val: &JsVal, depth: usize) -> String {
	val.inspect(depth, 0)
}

pub fn inspect_with_colors(val: &JsVal, depth: usize, colors: bool) -> String {
	if !colors {
		return val.inspect(depth, 0);
	}
	match val {
		JsVal::Number(n) => format!("\x1b[33m{}\x1b[39m", crate::value::format_js_number(*n)),
		JsVal::Bool(b) => {
			if *b {
				"\x1b[33mtrue\x1b[39m".to_owned()
			} else {
				"\x1b[33mfalse\x1b[39m".to_owned()
			}
		}
		JsVal::Str(_) => format!("\x1b[32m{}\x1b[39m", val.inspect(depth, 0)),
		JsVal::Null => "\x1b[1mnull\x1b[22m".to_owned(),
		JsVal::Undefined => "\x1b[90mundefined\x1b[39m".to_owned(),
		other => other.inspect(depth, 0),
	}
}

/// Node's printf-style `util.format(fmt, ...args)`.
pub fn format(args: &[JsVal]) -> String {
	if args.is_empty() {
		return String::new();
	}
	let Some(JsVal::Str(fmt)) = args.first() else {
		let mut out = String::with_capacity(args.len() * 12);
		for (i, v) in args.iter().enumerate() {
			if i > 0 {
				out.push(' ');
			}
			out.push_str(&v.inspect(2, 0));
		}
		return out;
	};
	let mut out = String::new();
	let mut idx = 1usize;
	let mut chars = fmt.chars().peekable();
	while let Some(c) = chars.next() {
		if c == '%' {
			if let Some(&spec) = chars.peek() {
				match spec {
					'%' => {
						chars.next();
						out.push('%');
						continue;
					}
					's' if idx < args.len() => {
						chars.next();
						out.push_str(&args[idx].as_str_lossy());
						idx += 1;
						continue;
					}
					'd' | 'i' if idx < args.len() => {
						chars.next();
						out.push_str(&args[idx].as_i64().to_string());
						idx += 1;
						continue;
					}
					'f' if idx < args.len() => {
						chars.next();
						use std::fmt::Write as _;
						let _ = write!(out, "{}", args[idx].as_f64());
						idx += 1;
						continue;
					}
					'j' if idx < args.len() => {
						chars.next();
						let json = serde_json::to_string(&args[idx].to_json())
							.unwrap_or_else(|_| "undefined".to_owned());
						out.push_str(&json);
						idx += 1;
						continue;
					}
					'o' | 'O' if idx < args.len() => {
						chars.next();
						out.push_str(&args[idx].inspect(2, 0));
						idx += 1;
						continue;
					}
					_ => {}
				}
			}
		}
		out.push(c);
	}
	while idx < args.len() {
		out.push(' ');
		match &args[idx] {
			JsVal::Str(s) => out.push_str(s),
			other => out.push_str(&other.inspect(2, 0)),
		}
		idx += 1;
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"inspect" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			let depth = args
				.get(1)
				.and_then(|o| o.get("depth").as_f64().is_finite().then(|| o.get("depth").as_i64().max(0) as usize))
				.unwrap_or(2);
			Ok(JsVal::Str(inspect(&v, depth)))
		}
		"format" => Ok(JsVal::Str(format(args))),
		"isDeepStrictEqual" => {
			let a = args.first().cloned().unwrap_or(JsVal::Undefined);
			let b = args.get(1).cloned().unwrap_or(JsVal::Undefined);
			Ok(JsVal::Bool(a.deep_strict_equal(&b)))
		}
		"types.isArray" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Array(_))))),
		"types.isBuffer" | "types.isUint8Array" | "types.isTypedArray" => {
			Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Bytes(_)))))
		}
		"types.isFunction" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Function { .. })))),
		"types.isNull" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Null)))),
		"types.isUndefined" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Undefined)))),
		"types.isNativeError" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Error { .. })))),
		"types.isPrimitive" => Ok(JsVal::Bool(matches!(
			args.first(),
			Some(JsVal::Undefined | JsVal::Null | JsVal::Bool(_) | JsVal::Number(_) | JsVal::Str(_))
		))),
		"TextEncoder.encode" => {
			let s = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Bytes(s.into_bytes()))
		}
		"TextDecoder.decode" => {
			let b = args.first().map(JsVal::as_bytes).unwrap_or_default();
			Ok(JsVal::Str(String::from_utf8_lossy(&b).into_owned()))
		}
		other => Err(format!("TypeError: util.{other} is not a function")),
	}
}
