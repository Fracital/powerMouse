//! Shared dynamic JavaScript value representation and conversions to/from
//! `js2wasm`'s NaN-boxed i64 linear memory heap and `serde_json::Value`.

use std::collections::BTreeMap;

use js2wasm_runner::runtime::{
	TAG_HI_ARR, TAG_HI_BOOL, TAG_HI_CLOSURE, TAG_HI_DOM, TAG_HI_NULL, TAG_HI_OBJ, TAG_HI_STR,
	TAG_HI_UNDEF, VAL_UNDEF, VmContext, WASM_PAGE_SIZE,
};

pub const HEAP_TAG_STR: u32 = 1;
pub const HEAP_TAG_OBJ: u32 = 4;
pub const HEAP_TAG_ARR: u32 = 5;
pub const HDR_HEAP_PTR: usize = 0;

pub const VAL_NULL: i64 = 0xfff8_0002_0000_0000_u64 as i64;
pub const VAL_FALSE: i64 = 0xfff8_0003_0000_0000_u64 as i64;
pub const VAL_TRUE: i64 = 0xfff8_0003_0000_0001_u64 as i64;

#[derive(Debug, Clone, PartialEq)]
pub enum JsVal {
	Undefined,
	Null,
	Bool(bool),
	Number(f64),
	Str(String),
	Bytes(Vec<u8>),
	Array(Vec<JsVal>),
	Object(BTreeMap<String, JsVal>),
	Function { name: String },
	Error { name: String, message: String, stack: String },
}

impl JsVal {
	pub fn is_truthy(&self) -> bool {
		match self {
			Self::Undefined | Self::Null => false,
			Self::Bool(b) => *b,
			Self::Number(n) => *n != 0.0 && !n.is_nan(),
			Self::Str(s) => !s.is_empty(),
			Self::Bytes(_) | Self::Array(_) | Self::Object(_) | Self::Function { .. } | Self::Error { .. } => true,
		}
	}

	pub fn type_of(&self) -> &'static str {
		match self {
			Self::Undefined => "undefined",
			Self::Null => "object",
			Self::Bool(_) => "boolean",
			Self::Number(_) => "number",
			Self::Str(_) => "string",
			Self::Bytes(_) | Self::Array(_) | Self::Object(_) | Self::Error { .. } => "object",
			Self::Function { .. } => "function",
		}
	}

	pub fn write_str_lossy(&self, out: &mut String) {
		match self {
			Self::Undefined => out.push_str("undefined"),
			Self::Null => out.push_str("null"),
			Self::Bool(true) => out.push_str("true"),
			Self::Bool(false) => out.push_str("false"),
			Self::Number(n) => out.push_str(&format_js_number(*n)),
			Self::Str(s) => out.push_str(s),
			Self::Bytes(b) => match std::str::from_utf8(b) {
				Ok(s) => out.push_str(s),
				Err(_) => out.push_str(&String::from_utf8_lossy(b)),
			},
			Self::Array(items) => {
				for (i, v) in items.iter().enumerate() {
					if i > 0 {
						out.push(',');
					}
					v.write_str_lossy(out);
				}
			}
			Self::Object(_) => out.push_str("[object Object]"),
			Self::Function { name } => {
				if name.is_empty() {
					out.push_str("[Function (anonymous)]");
				} else {
					out.push_str("[Function: ");
					out.push_str(name);
					out.push(']');
				}
			}
			Self::Error { name, message, .. } => {
				out.push_str(name);
				if !message.is_empty() {
					out.push_str(": ");
					out.push_str(message);
				}
			}
		}
	}

	pub fn as_str_lossy(&self) -> String {
		match self {
			Self::Undefined => "undefined".to_owned(),
			Self::Null => "null".to_owned(),
			Self::Bool(true) => "true".to_owned(),
			Self::Bool(false) => "false".to_owned(),
			Self::Number(n) => format_js_number(*n),
			Self::Str(s) => s.clone(),
			Self::Bytes(b) => std::str::from_utf8(b)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(b).into_owned()),
			Self::Array(items) => {
				let mut out = String::with_capacity(items.len().saturating_mul(8));
				for (i, v) in items.iter().enumerate() {
					if i > 0 {
						out.push(',');
					}
					v.write_str_lossy(&mut out);
				}
				out
			}
			Self::Object(_) => "[object Object]".to_owned(),
			Self::Function { name } => {
				if name.is_empty() {
					"[Function (anonymous)]".to_owned()
				} else {
					let mut out = String::with_capacity(name.len() + 12);
					out.push_str("[Function: ");
					out.push_str(name);
					out.push(']');
					out
				}
			}
			Self::Error { name, message, .. } => {
				if message.is_empty() {
					name.clone()
				} else {
					let mut out = String::with_capacity(name.len() + message.len() + 2);
					out.push_str(name);
					out.push_str(": ");
					out.push_str(message);
					out
				}
			}
		}
	}

	pub fn as_bytes(&self) -> Vec<u8> {
		match self {
			Self::Bytes(b) => b.clone(),
			Self::Str(s) => s.as_bytes().to_vec(),
			Self::Array(items) => items.iter().map(|v| (v.as_f64() as i64 & 0xff) as u8).collect(),
			Self::Undefined | Self::Null => Vec::new(),
			Self::Number(n) => vec![(*n as i64 & 0xff) as u8],
			Self::Bool(b) => vec![u8::from(*b)],
			_ => self.as_str_lossy().into_bytes(),
		}
	}

	pub fn borrow_bytes(&self) -> std::borrow::Cow<'_, [u8]> {
		match self {
			Self::Bytes(b) => std::borrow::Cow::Borrowed(b.as_slice()),
			Self::Str(s) => std::borrow::Cow::Borrowed(s.as_bytes()),
			Self::Undefined | Self::Null => std::borrow::Cow::Borrowed(&[]),
			_ => std::borrow::Cow::Owned(self.as_bytes()),
		}
	}

	pub fn borrow_str(&self) -> std::borrow::Cow<'_, str> {
		match self {
			Self::Undefined => std::borrow::Cow::Borrowed("undefined"),
			Self::Null => std::borrow::Cow::Borrowed("null"),
			Self::Bool(true) => std::borrow::Cow::Borrowed("true"),
			Self::Bool(false) => std::borrow::Cow::Borrowed("false"),
			Self::Str(s) => std::borrow::Cow::Borrowed(s.as_str()),
			Self::Bytes(b) => match std::str::from_utf8(b) {
				Ok(s) => std::borrow::Cow::Borrowed(s),
				Err(_) => String::from_utf8_lossy(b),
			},
			Self::Object(_) => std::borrow::Cow::Borrowed("[object Object]"),
			Self::Function { name } if name.is_empty() => {
				std::borrow::Cow::Borrowed("[Function (anonymous)]")
			}
			Self::Error { name, message, .. } if message.is_empty() => {
				std::borrow::Cow::Borrowed(name.as_str())
			}
			_ => std::borrow::Cow::Owned(self.as_str_lossy()),
		}
	}

	pub fn as_f64(&self) -> f64 {
		match self {
			Self::Undefined => f64::NAN,
			Self::Null => 0.0,
			Self::Bool(true) => 1.0,
			Self::Bool(false) => 0.0,
			Self::Number(n) => *n,
			Self::Str(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
			_ => f64::NAN,
		}
	}

	pub fn as_i64(&self) -> i64 {
		let f = self.as_f64();
		if f.is_nan() || f.is_infinite() {
			0
		} else {
			f as i64
		}
	}

	pub fn as_object(&self) -> Option<&BTreeMap<String, JsVal>> {
		match self {
			Self::Object(m) => Some(m),
			_ => None,
		}
	}

	pub fn as_array(&self) -> Option<&[JsVal]> {
		match self {
			Self::Array(v) => Some(v),
			_ => None,
		}
	}

	pub fn get(&self, key: &str) -> JsVal {
		match self {
			Self::Object(m) => m.get(key).cloned().unwrap_or(Self::Undefined),
			Self::Array(arr) => {
				if key == "length" {
					Self::Number(arr.len() as f64)
				} else if let Ok(i) = key.parse::<usize>() {
					arr.get(i).cloned().unwrap_or(Self::Undefined)
				} else {
					Self::Undefined
				}
			}
			Self::Bytes(b) if key == "length" => Self::Number(b.len() as f64),
			Self::Str(s) if key == "length" => Self::Number(
				if s.is_ascii() {
					s.len()
				} else {
					s.encode_utf16().count()
				} as f64,
			),
			Self::Error { name, message, stack } => match key {
				"name" => Self::Str(name.clone()),
				"message" => Self::Str(message.clone()),
				"stack" => Self::Str(stack.clone()),
				_ => Self::Undefined,
			},
			_ => Self::Undefined,
		}
	}

	pub fn obj_from_pairs(pairs: impl IntoIterator<Item = (&'static str, JsVal)>) -> Self {
		let mut m = BTreeMap::new();
		for (k, v) in pairs {
			m.insert(k.to_owned(), v);
		}
		Self::Object(m)
	}

	pub fn deep_strict_equal(&self, other: &Self) -> bool {
		match (self, other) {
			(Self::Undefined, Self::Undefined) | (Self::Null, Self::Null) => true,
			(Self::Bool(a), Self::Bool(b)) => a == b,
			(Self::Number(a), Self::Number(b)) => {
				if a.is_nan() && b.is_nan() {
					true
				} else {
					a.to_bits() == b.to_bits()
				}
			}
			(Self::Str(a), Self::Str(b)) => a == b,
			(Self::Bytes(a), Self::Bytes(b)) => a == b,
			(Self::Array(a), Self::Array(b)) => {
				a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.deep_strict_equal(y))
			}
			(Self::Object(a), Self::Object(b)) => {
				a.len() == b.len()
					&& a.iter()
						.zip(b.iter())
						.all(|((ak, av), (bk, bv))| ak == bk && av.deep_strict_equal(bv))
			}
			(Self::Function { name: a }, Self::Function { name: b }) => a == b,
			(
				Self::Error { name: n1, message: m1, .. },
				Self::Error { name: n2, message: m2, .. },
			) => n1 == n2 && m1 == m2,
			_ => false,
		}
	}

	pub fn loose_equal(&self, other: &Self) -> bool {
		match (self, other) {
			(Self::Null, Self::Undefined) | (Self::Undefined, Self::Null) => true,
			(Self::Number(a), Self::Number(b)) => a == b,
			(Self::Number(a), Self::Str(b)) | (Self::Str(b), Self::Number(a)) => {
				let nb = b.trim().parse::<f64>().unwrap_or(f64::NAN);
				*a == nb
			}
			(Self::Bool(b), other) | (other, Self::Bool(b)) => {
				Self::Number(if *b { 1.0 } else { 0.0 }).loose_equal(other)
			}
			_ => self.deep_strict_equal(other),
		}
	}

	/// Format a value like Node's `util.inspect` into `out`.
	pub fn inspect_into(&self, out: &mut String, depth: usize, indent: usize) {
		match self {
			Self::Undefined => out.push_str("undefined"),
			Self::Null => out.push_str("null"),
			Self::Bool(true) => out.push_str("true"),
			Self::Bool(false) => out.push_str("false"),
			Self::Number(n) => out.push_str(&format_js_number(*n)),
			Self::Str(s) => push_js_string_literal(out, s),
			Self::Bytes(b) => {
				if b.is_empty() {
					out.push_str("<Buffer >");
					return;
				}
				const HEX_BYTES: [[u8; 2]; 256] = {
					const HEX: &[u8; 16] = b"0123456789abcdef";
					let mut t = [[0u8; 2]; 256];
					let mut i = 0usize;
					while i < 256 {
						t[i] = [HEX[i >> 4], HEX[i & 0x0f]];
						i += 1;
					}
					t
				};
				let shown = b.len().min(50);
				let mut buf = [0u8; 158];
				buf[..8].copy_from_slice(b"<Buffer ");
				let mut p = 8usize;
				for (i, &byte) in b[..shown].iter().enumerate() {
					if i > 0 {
						buf[p] = b' ';
						p += 1;
					}
					let pair = HEX_BYTES[byte as usize];
					buf[p] = pair[0];
					buf[p + 1] = pair[1];
					p += 2;
				}
				if b.len() > 50 {
					// SAFETY: buf[..p] contains only ASCII bytes.
					out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[..p]) });
					out.push_str(" ... ");
					push_usize_dec(out, b.len() - 50);
					out.push_str(" more bytes>");
				} else {
					buf[p] = b'>';
					p += 1;
					// SAFETY: buf[..p] contains only ASCII bytes.
					out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[..p]) });
				}
			}
			Self::Array(items) => {
				if items.is_empty() {
					out.push_str("[]");
					return;
				}
				if depth == 0 {
					out.push_str("[Array]");
					return;
				}
				out.reserve(items.len() * 8 + 4);
				out.push_str("[ ");
				for (i, v) in items.iter().enumerate() {
					if i > 0 {
						out.push_str(", ");
					}
					v.inspect_into(out, depth - 1, indent + 2);
				}
				out.push_str(" ]");
			}
			Self::Object(map) => {
				if map.is_empty() {
					out.push_str("{}");
					return;
				}
				if depth == 0 {
					out.push_str("[Object]");
					return;
				}
				out.reserve(map.len() * 16 + 4);
				out.push_str("{ ");
				for (i, (k, v)) in map.iter().enumerate() {
					if i > 0 {
						out.push_str(", ");
					}
					if is_simple_ident(k) {
						out.push_str(k);
					} else {
						push_js_string_literal(out, k);
					}
					out.push_str(": ");
					v.inspect_into(out, depth - 1, indent + 2);
				}
				out.push_str(" }");
			}
			Self::Function { name } => {
				if name.is_empty() {
					out.push_str("[Function (anonymous)]");
				} else {
					out.push_str("[Function: ");
					out.push_str(name);
					out.push(']');
				}
			}
			Self::Error { name, message, stack } => {
				if !stack.is_empty() {
					out.push_str(stack);
				} else if message.is_empty() {
					out.push_str(name);
				} else {
					out.push_str(name);
					out.push_str(": ");
					out.push_str(message);
				}
			}
		}
	}

	/// Format a value like Node's `util.inspect`.
	pub fn inspect(&self, depth: usize, indent: usize) -> String {
		match self {
			Self::Undefined => "undefined".to_owned(),
			Self::Null => "null".to_owned(),
			Self::Bool(true) => "true".to_owned(),
			Self::Bool(false) => "false".to_owned(),
			Self::Number(n) => format_js_number(*n),
			_ => {
				let mut out = String::with_capacity(128);
				self.inspect_into(&mut out, depth, indent);
				out
			}
		}
	}

	pub fn to_json(&self) -> serde_json::Value {
		match self {
			Self::Undefined | Self::Null | Self::Function { .. } => serde_json::Value::Null,
			Self::Bool(b) => serde_json::Value::Bool(*b),
			Self::Number(n) => {
				if n.is_finite() && n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
					serde_json::Value::Number(serde_json::Number::from(*n as i64))
				} else {
					serde_json::Number::from_f64(*n)
						.map(serde_json::Value::Number)
						.unwrap_or(serde_json::Value::Null)
				}
			}
			Self::Str(s) => serde_json::Value::String(s.clone()),
			Self::Bytes(b) => {
				let mut m = serde_json::Map::new();
				m.insert("type".to_owned(), serde_json::Value::String("Buffer".to_owned()));
				m.insert(
					"data".to_owned(),
					serde_json::Value::Array(b.iter().map(|&x| serde_json::Value::from(x)).collect()),
				);
				serde_json::Value::Object(m)
			}
			Self::Array(items) => {
				serde_json::Value::Array(items.iter().map(Self::to_json).collect())
			}
			Self::Object(map) => {
				let mut m = serde_json::Map::new();
				for (k, v) in map {
					if !matches!(v, Self::Undefined | Self::Function { .. }) {
						m.insert(k.clone(), v.to_json());
					}
				}
				serde_json::Value::Object(m)
			}
			Self::Error { name, message, stack } => {
				let mut m = serde_json::Map::new();
				m.insert("name".to_owned(), serde_json::Value::String(name.clone()));
				m.insert("message".to_owned(), serde_json::Value::String(message.clone()));
				m.insert("stack".to_owned(), serde_json::Value::String(stack.clone()));
				serde_json::Value::Object(m)
			}
		}
	}

	pub fn from_json(v: serde_json::Value) -> Self {
		match v {
			serde_json::Value::Null => Self::Null,
			serde_json::Value::Bool(b) => Self::Bool(b),
			serde_json::Value::Number(n) => Self::Number(n.as_f64().unwrap_or(0.0)),
			serde_json::Value::String(s) => Self::Str(s),
			serde_json::Value::Array(arr) => Self::Array(arr.into_iter().map(Self::from_json).collect()),
			serde_json::Value::Object(map) => {
				let mut out = BTreeMap::new();
				for (k, val) in map {
					out.insert(k, Self::from_json(val));
				}
				Self::Object(out)
			}
		}
	}
}

pub fn format_js_number(n: f64) -> String {
	if n.is_nan() {
		"NaN".to_owned()
	} else if n.is_infinite() {
		if n.is_sign_negative() {
			"-Infinity".to_owned()
		} else {
			"Infinity".to_owned()
		}
	} else if n == 0.0 {
		if n.is_sign_negative() {
			"-0".to_owned()
		} else {
			"0".to_owned()
		}
	} else if n.abs() < 1e-6 || n.abs() >= 1e21 {
		use std::fmt::Write as _;
		let mut s = String::with_capacity(32);
		let _ = write!(s, "{n:e}");
		if let Some(pos) = s.as_bytes().iter().rposition(|&b| b == b'e') {
			if s.as_bytes().get(pos + 1).is_some_and(|&b| b != b'-') {
				s.insert(pos + 1, '+');
			}
		}
		s
	} else if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
		let v = n as i64;
		if v == 0 {
			return "0".to_owned();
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
		unsafe { String::from_utf8_unchecked(buf[pos..21].to_vec()) }
	} else {
		format!("{n}")
	}
}

fn push_usize_dec(out: &mut String, mut v: usize) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
}

const JS_ESC_LUT: [bool; 256] = {
	let mut t = [false; 256];
	t[b'\\' as usize] = true;
	t[b'\'' as usize] = true;
	t[b'\n' as usize] = true;
	t[b'\r' as usize] = true;
	t[b'\t' as usize] = true;
	t[0] = true;
	t
};

fn push_js_string_literal(out: &mut String, s: &str) {
	let bytes = s.as_bytes();
	out.reserve(bytes.len() + 2);
	out.push('\'');
	let Some(first) = bytes.iter().position(|&b| JS_ESC_LUT[b as usize]) else {
		out.push_str(s);
		out.push('\'');
		return;
	};
	let mut start = 0usize;
	let mut i = first;
	while i < bytes.len() {
		let b = bytes[i];
		if JS_ESC_LUT[b as usize] {
			let esc = match b {
				b'\\' => "\\\\",
				b'\'' => "\\'",
				b'\n' => "\\n",
				b'\r' => "\\r",
				b'\t' => "\\t",
				_ => "\\0",
			};
			if i > start {
				out.push_str(&s[start..i]);
			}
			out.push_str(esc);
			start = i + 1;
		}
		i += 1;
	}
	if start < bytes.len() {
		out.push_str(&s[start..]);
	}
	out.push('\'');
}

const JS_IDENT_START: u8 = 1;
const JS_IDENT_CONT: u8 = 2;

const JS_IDENT_LUT: [u8; 256] = {
	let mut t = [0u8; 256];
	let mut i = b'0';
	while i <= b'9' {
		t[i as usize] = JS_IDENT_CONT;
		i += 1;
	}
	let mut i = b'A';
	while i <= b'Z' {
		t[i as usize] = JS_IDENT_START | JS_IDENT_CONT;
		i += 1;
	}
	let mut i = b'a';
	while i <= b'z' {
		t[i as usize] = JS_IDENT_START | JS_IDENT_CONT;
		i += 1;
	}
	t[b'_' as usize] = JS_IDENT_START | JS_IDENT_CONT;
	t[b'$' as usize] = JS_IDENT_START | JS_IDENT_CONT;
	t
};

#[inline]
fn is_simple_ident(s: &str) -> bool {
	let bytes = s.as_bytes();
	let Some((&first, rest)) = bytes.split_first() else {
		return false;
	};
	if (JS_IDENT_LUT[first as usize] & JS_IDENT_START) == 0 {
		return false;
	}
	rest.iter()
		.all(|&b| (JS_IDENT_LUT[b as usize] & JS_IDENT_CONT) != 0)
}

// ---------------------------------------------------------------------------
// Linear-memory NaN-boxed encode / decode helpers for Cranelift host callbacks
// ---------------------------------------------------------------------------

unsafe fn read_u32(vmctx: *const VmContext, addr: usize) -> Option<u32> {
	let ctx = unsafe { &*vmctx };
	if addr.checked_add(4)? > ctx.mem_len {
		return None;
	}
	let mut buf = [0u8; 4];
	unsafe {
		std::ptr::copy_nonoverlapping(ctx.mem_ptr.add(addr), buf.as_mut_ptr(), 4);
	}
	Some(u32::from_le_bytes(buf))
}

unsafe fn read_u64(vmctx: *const VmContext, addr: usize) -> Option<u64> {
	let ctx = unsafe { &*vmctx };
	if addr.checked_add(8)? > ctx.mem_len {
		return None;
	}
	let mut buf = [0u8; 8];
	unsafe {
		std::ptr::copy_nonoverlapping(ctx.mem_ptr.add(addr), buf.as_mut_ptr(), 8);
	}
	Some(u64::from_le_bytes(buf))
}

pub unsafe fn read_mem_str(vmctx: *const VmContext, ptr: i32, len: i32) -> String {
	if vmctx.is_null() || ptr < 0 || len <= 0 {
		return String::new();
	}
	let ctx = unsafe { &*vmctx };
	let start = ptr as usize;
	let Some(end) = start.checked_add(len as usize) else {
		return String::new();
	};
	if end > ctx.mem_len {
		return String::new();
	}
	let slice = unsafe { std::slice::from_raw_parts(ctx.mem_ptr.add(start), len as usize) };
	std::str::from_utf8(slice)
		.map(str::to_owned)
		.unwrap_or_else(|_| String::from_utf8_lossy(slice).into_owned())
}

/// Decode a NaN-boxed i64 value from WASM linear memory into a `JsVal`.
pub unsafe fn decode_wasm_val(vmctx: *const VmContext, raw: i64, depth: usize) -> JsVal {
	if depth > 16 || vmctx.is_null() {
		return JsVal::Undefined;
	}
	let bits = raw as u64;
	let hi = (bits >> 32) as u32;
	let lo = (bits & 0xffff_ffff) as u32;
	match hi {
		TAG_HI_UNDEF => JsVal::Undefined,
		TAG_HI_NULL => JsVal::Null,
		TAG_HI_BOOL => JsVal::Bool(lo != 0),
		TAG_HI_STR => {
			let addr = lo as usize;
			if let Some(len) = unsafe { read_u32(vmctx, addr + 4) } {
				let s = unsafe { read_mem_str(vmctx, (addr + 8) as i32, len as i32) };
				JsVal::Str(s)
			} else {
				JsVal::Str(String::new())
			}
		}
		TAG_HI_ARR => {
			let addr = lo as usize;
			let len = unsafe { read_u32(vmctx, addr + 4) }.unwrap_or(0) as usize;
			let items_ptr = unsafe { read_u32(vmctx, addr + 12) }.unwrap_or(0) as usize;
			let mut items = Vec::with_capacity(len.min(4096));
			for i in 0..len.min(4096) {
				if let Some(el) = unsafe { read_u64(vmctx, items_ptr + i * 8) } {
					items.push(unsafe { decode_wasm_val(vmctx, el as i64, depth + 1) });
				}
			}
			JsVal::Array(items)
		}
		TAG_HI_OBJ => {
			let addr = lo as usize;
			let count = unsafe { read_u32(vmctx, addr + 4) }.unwrap_or(0) as usize;
			let entries_ptr = unsafe { read_u32(vmctx, addr + 12) }.unwrap_or(0) as usize;
			let mut map = BTreeMap::new();
			for i in 0..count.min(1024) {
				let entry = entries_ptr + i * 16;
				let Some(key_ptr) = (unsafe { read_u32(vmctx, entry) }) else {
					continue;
				};
				if key_ptr == 0 {
					continue;
				}
				let Some(key_len) = (unsafe { read_u32(vmctx, key_ptr as usize + 4) }) else {
					continue;
				};
				let key = unsafe { read_mem_str(vmctx, (key_ptr + 8) as i32, key_len as i32) };
				let val_bits = unsafe { read_u64(vmctx, entry + 8) }.unwrap_or(VAL_UNDEF as u64);
				map.insert(key, unsafe { decode_wasm_val(vmctx, val_bits as i64, depth + 1) });
			}
			JsVal::Object(map)
		}
		TAG_HI_CLOSURE => JsVal::Function { name: String::new() },
		TAG_HI_DOM => JsVal::Object(BTreeMap::new()),
		_ => JsVal::Number(f64::from_bits(bits)),
	}
}

/// Bump-allocate bytes inside the WASM module's linear memory, growing pages if needed.
unsafe fn alloc_in_wasm(vmctx: *mut VmContext, backing: &mut Vec<u8>, size: usize) -> Option<u32> {
	let aligned = (size + 7) & !7;
	let ctx = unsafe { &mut *vmctx };
	let cur = unsafe { read_u32(vmctx, HDR_HEAP_PTR) }.unwrap_or(1024) as usize;
	let start = (cur + 7) & !7;
	let end = start.checked_add(aligned)?;
	if end > backing.len() {
		let needed_pages = end.div_ceil(WASM_PAGE_SIZE) as u32;
		if needed_pages > ctx.mem_max_pages {
			return None;
		}
		let new_len = (needed_pages as usize).saturating_mul(WASM_PAGE_SIZE);
		backing.resize(new_len, 0);
		ctx.mem_pages = needed_pages;
		ctx.mem_ptr = backing.as_mut_ptr();
		ctx.mem_len = backing.len();
	}
	let end_bytes = (end as u32).to_le_bytes();
	backing[HDR_HEAP_PTR..HDR_HEAP_PTR + 4].copy_from_slice(&end_bytes);
	Some(start as u32)
}

unsafe fn write_str_in_wasm(vmctx: *mut VmContext, backing: &mut Vec<u8>, s: &str) -> Option<u32> {
	let bytes = s.as_bytes();
	let ptr = unsafe { alloc_in_wasm(vmctx, backing, 8 + bytes.len()) }?;
	let base = ptr as usize;
	backing[base..base + 4].copy_from_slice(&HEAP_TAG_STR.to_le_bytes());
	backing[base + 4..base + 8].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
	backing[base + 8..base + 8 + bytes.len()].copy_from_slice(bytes);
	Some(ptr)
}

/// Encode a `JsVal` as a NaN-boxed i64 inside the WASM module's linear memory.
pub unsafe fn encode_wasm_val(
	vmctx: *mut VmContext,
	backing: &mut Vec<u8>,
	val: &JsVal,
	depth: usize,
) -> i64 {
	if depth > 16 || vmctx.is_null() {
		return VAL_UNDEF;
	}
	match val {
		JsVal::Undefined => VAL_UNDEF,
		JsVal::Null => VAL_NULL,
		JsVal::Bool(true) => VAL_TRUE,
		JsVal::Bool(false) => VAL_FALSE,
		JsVal::Number(n) => f64::to_bits(*n) as i64,
		JsVal::Str(s) => {
			if let Some(ptr) = unsafe { write_str_in_wasm(vmctx, backing, s) } {
				(((TAG_HI_STR as u64) << 32) | (ptr as u64)) as i64
			} else {
				VAL_UNDEF
			}
		}
		JsVal::Bytes(b) => {
			let len = b.len();
			let Some(arr_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, 16) }) else {
				return VAL_UNDEF;
			};
			let Some(items_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, len.max(1) * 8) }) else {
				return VAL_UNDEF;
			};
			let ab = arr_ptr as usize;
			backing[ab..ab + 4].copy_from_slice(&HEAP_TAG_ARR.to_le_bytes());
			backing[ab + 4..ab + 8].copy_from_slice(&(len as u32).to_le_bytes());
			backing[ab + 8..ab + 12].copy_from_slice(&(len.max(1) as u32).to_le_bytes());
			backing[ab + 12..ab + 16].copy_from_slice(&items_ptr.to_le_bytes());
			for (i, &byte) in b.iter().enumerate() {
				let enc = (byte as f64).to_bits() as i64;
				let off = items_ptr as usize + i * 8;
				backing[off..off + 8].copy_from_slice(&enc.to_le_bytes());
			}
			(((TAG_HI_ARR as u64) << 32) | (arr_ptr as u64)) as i64
		}
		JsVal::Array(items) => {
			let len = items.len();
			let Some(arr_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, 16) }) else {
				return VAL_UNDEF;
			};
			let Some(items_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, len.max(1) * 8) }) else {
				return VAL_UNDEF;
			};
			let ab = arr_ptr as usize;
			backing[ab..ab + 4].copy_from_slice(&HEAP_TAG_ARR.to_le_bytes());
			backing[ab + 4..ab + 8].copy_from_slice(&(len as u32).to_le_bytes());
			backing[ab + 8..ab + 12].copy_from_slice(&(len.max(1) as u32).to_le_bytes());
			backing[ab + 12..ab + 16].copy_from_slice(&items_ptr.to_le_bytes());
			for (i, item) in items.iter().enumerate() {
				let enc = unsafe { encode_wasm_val(vmctx, backing, item, depth + 1) };
				let off = items_ptr as usize + i * 8;
				backing[off..off + 8].copy_from_slice(&enc.to_le_bytes());
			}
			(((TAG_HI_ARR as u64) << 32) | (arr_ptr as u64)) as i64
		}
		JsVal::Object(map) => {
			let count = map.len();
			let Some(obj_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, 16) }) else {
				return VAL_UNDEF;
			};
			let Some(entries_ptr) = (unsafe { alloc_in_wasm(vmctx, backing, count.max(1) * 16) }) else {
				return VAL_UNDEF;
			};
			let ob = obj_ptr as usize;
			backing[ob..ob + 4].copy_from_slice(&HEAP_TAG_OBJ.to_le_bytes());
			backing[ob + 4..ob + 8].copy_from_slice(&(count as u32).to_le_bytes());
			backing[ob + 8..ob + 12].copy_from_slice(&(count.max(1) as u32).to_le_bytes());
			backing[ob + 12..ob + 16].copy_from_slice(&entries_ptr.to_le_bytes());
			for (i, (k, v)) in map.iter().enumerate() {
				let Some(kp) = (unsafe { write_str_in_wasm(vmctx, backing, k) }) else {
					continue;
				};
				let enc = unsafe { encode_wasm_val(vmctx, backing, v, depth + 1) };
				let off = entries_ptr as usize + i * 16;
				backing[off..off + 4].copy_from_slice(&kp.to_le_bytes());
				backing[off + 4..off + 8].copy_from_slice(&0u32.to_le_bytes());
				backing[off + 8..off + 16].copy_from_slice(&enc.to_le_bytes());
			}
			(((TAG_HI_OBJ as u64) << 32) | (obj_ptr as u64)) as i64
		}
		JsVal::Function { .. } => (((TAG_HI_CLOSURE as u64) << 32) | 1u64) as i64,
		JsVal::Error { name, message, stack } => {
			let mut m = BTreeMap::new();
			m.insert("name".to_owned(), JsVal::Str(name.clone()));
			m.insert("message".to_owned(), JsVal::Str(message.clone()));
			m.insert("stack".to_owned(), JsVal::Str(stack.clone()));
			unsafe { encode_wasm_val(vmctx, backing, &JsVal::Object(m), depth + 1) }
		}
	}
}
