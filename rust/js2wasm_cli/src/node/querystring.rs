//! `node:querystring` implementation: `parse`, `stringify`, `escape`, `unescape`.

use std::collections::BTreeMap;

use crate::value::JsVal;

const HEX_VAL: [u8; 256] = {
	let mut t = [0xffu8; 256];
	let mut i = 0u8;
	while i < 10 {
		t[(b'0' + i) as usize] = i;
		i += 1;
	}
	let mut i = 0u8;
	while i < 6 {
		t[(b'a' + i) as usize] = 10 + i;
		t[(b'A' + i) as usize] = 10 + i;
		i += 1;
	}
	t
};

pub(crate) fn percent_decode(s: &str, plus_as_space: bool) -> String {
	let bytes = s.as_bytes();
	let mut out = Vec::with_capacity(bytes.len());
	let mut i = 0usize;
	while i < bytes.len() {
		let b = bytes[i];
		if plus_as_space && b == b'+' {
			out.push(b' ');
			i += 1;
		} else if b == b'%' && i + 2 < bytes.len() {
			let hi = HEX_VAL[bytes[i + 1] as usize];
			let lo = HEX_VAL[bytes[i + 2] as usize];
			if hi < 16 && lo < 16 {
				out.push((hi << 4) | lo);
				i += 3;
			} else {
				out.push(b'%');
				i += 1;
			}
		} else {
			out.push(b);
			i += 1;
		}
	}
	match String::from_utf8(out) {
		Ok(valid) => valid,
		Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
	}
}

const QS_SAFE: [bool; 256] = {
	let mut t = [false; 256];
	let mut i = b'0';
	while i <= b'9' {
		t[i as usize] = true;
		i += 1;
	}
	let mut i = b'A';
	while i <= b'Z' {
		t[i as usize] = true;
		i += 1;
	}
	let mut i = b'a';
	while i <= b'z' {
		t[i as usize] = true;
		i += 1;
	}
	t[b'-' as usize] = true;
	t[b'.' as usize] = true;
	t[b'_' as usize] = true;
	t[b'~' as usize] = true;
	t
};

pub fn push_escape(out: &mut String, s: &str) {
	const HEX: &[u8; 16] = b"0123456789ABCDEF";
	let bytes = s.as_bytes();
	let mut start = 0usize;
	for (i, &b) in bytes.iter().enumerate() {
		if !QS_SAFE[b as usize] {
			if start < i {
				out.push_str(&s[start..i]);
			}
			out.push('%');
			out.push(HEX[(b >> 4) as usize] as char);
			out.push(HEX[(b & 0x0f) as usize] as char);
			start = i + 1;
		}
	}
	if start < bytes.len() {
		out.push_str(&s[start..]);
	}
}

pub fn escape(s: &str) -> String {
	if s.as_bytes().iter().all(|&b| QS_SAFE[b as usize]) {
		return s.to_owned();
	}
	let mut out = String::with_capacity(s.len() + 6);
	push_escape(&mut out, s);
	out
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
	percent_decode(s, true)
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
				let prev = std::mem::replace(existing, JsVal::Undefined);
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
		match v {
			JsVal::Array(items) => {
				for item in items {
					if !first {
						out.push_str(sep);
					}
					first = false;
					push_escape(&mut out, k);
					out.push_str(eq);
					push_escape(&mut out, &item.borrow_str());
				}
			}
			_ => {
				if !first {
					out.push_str(sep);
				}
				first = false;
				push_escape(&mut out, k);
				out.push_str(eq);
				push_escape(&mut out, &v.borrow_str());
			}
		}
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"escape" => Ok(JsVal::Str(escape(&args.first().map(JsVal::borrow_str).unwrap_or_default()))),
		"unescape" => Ok(JsVal::Str(unescape(&args.first().map(JsVal::borrow_str).unwrap_or_default()))),
		"parse" | "decode" => {
			let s = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let sep = args
				.get(1)
				.map(JsVal::borrow_str)
				.filter(|x| !x.is_empty())
				.unwrap_or(std::borrow::Cow::Borrowed("&"));
			let eq = args
				.get(2)
				.map(JsVal::borrow_str)
				.filter(|x| !x.is_empty())
				.unwrap_or(std::borrow::Cow::Borrowed("="));
			Ok(parse(&s, &sep, &eq))
		}
		"stringify" | "encode" => {
			let sep = args
				.get(1)
				.map(JsVal::borrow_str)
				.filter(|x| !x.is_empty())
				.unwrap_or(std::borrow::Cow::Borrowed("&"));
			let eq = args
				.get(2)
				.map(JsVal::borrow_str)
				.filter(|x| !x.is_empty())
				.unwrap_or(std::borrow::Cow::Borrowed("="));
			let s = match args.first() {
				Some(obj) => stringify(obj, &sep, &eq),
				None => stringify(&JsVal::Undefined, &sep, &eq),
			};
			Ok(JsVal::Str(s))
		}
		other => Err(super::method_not_a_function("querystring", other)),
	}
}
