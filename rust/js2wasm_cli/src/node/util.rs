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
		JsVal::Number(n) => {
			let num = crate::value::format_js_number(*n);
			let mut out = String::with_capacity(10 + num.len());
			out.push_str("\x1b[33m");
			out.push_str(&num);
			out.push_str("\x1b[39m");
			out
		}
		JsVal::Bool(b) => {
			if *b {
				"\x1b[33mtrue\x1b[39m".to_owned()
			} else {
				"\x1b[33mfalse\x1b[39m".to_owned()
			}
		}
		JsVal::Str(_) => {
			let s = val.inspect(depth, 0);
			let mut out = String::with_capacity(10 + s.len());
			out.push_str("\x1b[32m");
			out.push_str(&s);
			out.push_str("\x1b[39m");
			out
		}
		JsVal::Null => "\x1b[1mnull\x1b[22m".to_owned(),
		JsVal::Undefined => "\x1b[90mundefined\x1b[39m".to_owned(),
		other => other.inspect(depth, 0),
	}
}

#[inline]
fn push_i64_dec(out: &mut String, v: i64) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 21];
	let mut pos = 21usize;
	let neg = v < 0;
	let mut u = if neg { (-(v as i128)) as u64 } else { v as u64 };
	while u > 0 {
		pos -= 1;
		buf[pos] = b'0' + (u % 10) as u8;
		u /= 10;
	}
	if neg {
		pos -= 1;
		buf[pos] = b'-';
	}
	// SAFETY: buf[pos..21] contains only ASCII digits and optional '-'.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..21]) });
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
	let mut out = String::with_capacity(fmt.len() + args.len() * 8);
	let mut idx = 1usize;
	let bytes = fmt.as_bytes();
	if !bytes.contains(&b'%') {
		out.push_str(fmt);
	} else {
		let mut i = 0usize;
		let mut lit_start = 0usize;
		while i < bytes.len() {
			if bytes[i] == b'%' && i + 1 < bytes.len() {
				let spec = bytes[i + 1];
				let handled = match spec {
					b'%' => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						out.push('%');
						true
					}
					b's' if idx < args.len() => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						match &args[idx] {
							JsVal::Str(s) => out.push_str(s),
							other => out.push_str(&other.as_str_lossy()),
						}
						idx += 1;
						true
					}
					b'd' | b'i' if idx < args.len() => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						push_i64_dec(&mut out, args[idx].as_i64());
						idx += 1;
						true
					}
					b'f' if idx < args.len() => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						use std::fmt::Write as _;
						let _ = write!(out, "{}", args[idx].as_f64());
						idx += 1;
						true
					}
					b'j' if idx < args.len() => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						let json = serde_json::to_string(&args[idx].to_json())
							.unwrap_or_else(|_| "undefined".to_owned());
						out.push_str(&json);
						idx += 1;
						true
					}
					b'o' | b'O' if idx < args.len() => {
						if lit_start < i {
							out.push_str(&fmt[lit_start..i]);
						}
						args[idx].inspect_into(&mut out, 2, 0);
						idx += 1;
						true
					}
					_ => false,
				};
				if handled {
					i += 2;
					lit_start = i;
					continue;
				}
			}
			i += 1;
		}
		if lit_start < bytes.len() {
			out.push_str(&fmt[lit_start..]);
		}
	}
	while idx < args.len() {
		out.push(' ');
		match &args[idx] {
			JsVal::Str(s) => out.push_str(s),
			other => other.inspect_into(&mut out, 2, 0),
		}
		idx += 1;
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"inspect" => {
			let v = args.first().unwrap_or(&JsVal::Undefined);
			let depth = args
				.get(1)
				.and_then(|o| {
					let d = o.get("depth");
					d.as_f64().is_finite().then(|| d.as_i64().max(0) as usize)
				})
				.unwrap_or(2);
			Ok(JsVal::Str(inspect(v, depth)))
		}
		"format" => Ok(JsVal::Str(format(args))),
		"isDeepStrictEqual" => {
			let a = args.first().unwrap_or(&JsVal::Undefined);
			let b = args.get(1).unwrap_or(&JsVal::Undefined);
			Ok(JsVal::Bool(a.deep_strict_equal(b)))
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
			let s = match String::from_utf8(b) {
				Ok(s) => s,
				Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
			};
			Ok(JsVal::Str(s))
		}
		other => Err(super::method_not_a_function("util", other)),
	}
}
