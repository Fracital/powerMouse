//! `node:querystring` implementation: `parse`, `stringify`, `escape`, `unescape`.

use std::collections::BTreeMap;

use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};

use crate::value::JsVal;

const QS_ENCODE: &AsciiSet = &CONTROLS
	.add(b' ')
	.add(b'!')
	.add(b'"')
	.add(b'#')
	.add(b'$')
	.add(b'%')
	.add(b'&')
	.add(b'\'')
	.add(b'(')
	.add(b')')
	.add(b'*')
	.add(b'+')
	.add(b',')
	.add(b'/')
	.add(b':')
	.add(b';')
	.add(b'<')
	.add(b'=')
	.add(b'>')
	.add(b'?')
	.add(b'@')
	.add(b'[')
	.add(b'\\')
	.add(b']')
	.add(b'^')
	.add(b'`')
	.add(b'{')
	.add(b'|')
	.add(b'}');

pub fn push_escape(out: &mut String, s: &str) {
	for chunk in utf8_percent_encode(s, QS_ENCODE) {
		out.push_str(chunk);
	}
}

pub fn escape(s: &str) -> String {
	utf8_percent_encode(s, QS_ENCODE).to_string()
}

pub fn unescape(s: &str) -> String {
	if !s.bytes().any(|b| b == b'+' || b == b'%') {
		return s.to_owned();
	}
	if !s.as_bytes().contains(&b'%') {
		let mut out = String::with_capacity(s.len());
		for (i, part) in s.split('+').enumerate() {
			if i > 0 {
				out.push(' ');
			}
			out.push_str(part);
		}
		return out;
	}
	let replaced = s.replace('+', " ");
	percent_decode_str(&replaced).decode_utf8_lossy().into_owned()
}

pub fn parse(input: &str, sep: &str, eq: &str) -> JsVal {
	let trimmed = input.strip_prefix('?').unwrap_or(input);
	let mut out: BTreeMap<String, JsVal> = BTreeMap::new();
	if trimmed.is_empty() {
		return JsVal::Object(out);
	}
	for pair in trimmed.split(sep) {
		if pair.is_empty() {
			continue;
		}
		let (raw_k, raw_v) = match pair.split_once(eq) {
			Some((k, v)) => (k, v),
			None => (pair, ""),
		};
		let k = unescape(raw_k);
		let v = unescape(raw_v);
		match out.get_mut(&k) {
			None => {
				out.insert(k, JsVal::Str(v));
			}
			Some(JsVal::Array(arr)) => {
				arr.push(JsVal::Str(v));
			}
			Some(existing) => {
				let prev = existing.clone();
				*existing = JsVal::Array(vec![prev, JsVal::Str(v)]);
			}
		}
	}
	JsVal::Object(out)
}

pub fn stringify(obj: &JsVal, sep: &str, eq: &str) -> String {
	let Some(map) = obj.as_object() else {
		return String::new();
	};
	let mut out = String::with_capacity(map.len() * 24);
	let mut first = true;
	for (k, v) in map {
		let ek = escape(k);
		match v {
			JsVal::Array(items) => {
				for item in items {
					if !first {
						out.push_str(sep);
					}
					first = false;
					out.push_str(&ek);
					out.push_str(eq);
					out.push_str(&escape(&item.as_str_lossy()));
				}
			}
			_ => {
				if !first {
					out.push_str(sep);
				}
				first = false;
				out.push_str(&ek);
				out.push_str(eq);
				out.push_str(&escape(&v.as_str_lossy()));
			}
		}
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"escape" => Ok(JsVal::Str(escape(&args.first().map(JsVal::as_str_lossy).unwrap_or_default()))),
		"unescape" => Ok(JsVal::Str(unescape(&args.first().map(JsVal::as_str_lossy).unwrap_or_default()))),
		"parse" | "decode" => {
			let s = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let sep = args.get(1).map(JsVal::as_str_lossy).filter(|x| !x.is_empty()).unwrap_or_else(|| "&".to_owned());
			let eq = args.get(2).map(JsVal::as_str_lossy).filter(|x| !x.is_empty()).unwrap_or_else(|| "=".to_owned());
			Ok(parse(&s, &sep, &eq))
		}
		"stringify" | "encode" => {
			let obj = args.first().cloned().unwrap_or(JsVal::Undefined);
			let sep = args.get(1).map(JsVal::as_str_lossy).filter(|x| !x.is_empty()).unwrap_or_else(|| "&".to_owned());
			let eq = args.get(2).map(JsVal::as_str_lossy).filter(|x| !x.is_empty()).unwrap_or_else(|| "=".to_owned());
			Ok(JsVal::Str(stringify(&obj, &sep, &eq)))
		}
		other => Err(format!("TypeError: querystring.{other} is not a function")),
	}
}
