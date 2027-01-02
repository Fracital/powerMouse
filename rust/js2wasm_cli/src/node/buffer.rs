//! `node:buffer` implementation: real `Buffer` encoding/decoding for
//! utf8, base64, base64url, hex, ascii, latin1/binary plus binary read/write,
//! `swap16`/`swap32`, `slice`/`subarray`, `copy`, `fill`, `indexOf`, `includes`.

use base64::Engine;

use crate::value::JsVal;

pub const POOL_SIZE: usize = 8192;

pub fn encode_string(input: &str, encoding: &str) -> Vec<u8> {
	match encoding.len() {
		3 if encoding.eq_ignore_ascii_case("hex") => hex::decode(input.trim()).unwrap_or_default(),
		5 if encoding.eq_ignore_ascii_case("ascii") => {
			if input.is_ascii() {
				return input.as_bytes().to_vec();
			}
			input.chars().map(|c| (c as u32 & 0xff) as u8).collect()
		}
		6 if encoding.eq_ignore_ascii_case("base64") => base64::engine::general_purpose::STANDARD
			.decode(input.trim())
			.unwrap_or_default(),
		6 if encoding.eq_ignore_ascii_case("latin1")
			|| encoding.eq_ignore_ascii_case("binary") =>
		{
			if input.is_ascii() {
				return input.as_bytes().to_vec();
			}
			input.chars().map(|c| (c as u32 & 0xff) as u8).collect()
		}
		9 if encoding.eq_ignore_ascii_case("base64url") => {
			base64::engine::general_purpose::URL_SAFE_NO_PAD
				.decode(input.trim().trim_end_matches('='))
				.unwrap_or_default()
		}
		_ => input.as_bytes().to_vec(),
	}
}

pub fn decode_bytes(bytes: &[u8], encoding: &str) -> JsVal {
	let s = match encoding.len() {
		3 if encoding.eq_ignore_ascii_case("hex") => hex::encode(bytes),
		5 if encoding.eq_ignore_ascii_case("ascii") => {
			if bytes.is_ascii() {
				// SAFETY: is_ascii() guarantees every byte is valid UTF-8.
				return JsVal::Str(unsafe { std::str::from_utf8_unchecked(bytes) }.to_owned());
			}
			bytes.iter().map(|&b| (b & 0x7f) as char).collect()
		}
		6 if encoding.eq_ignore_ascii_case("base64") => {
			base64::engine::general_purpose::STANDARD.encode(bytes)
		}
		6 if encoding.eq_ignore_ascii_case("latin1")
			|| encoding.eq_ignore_ascii_case("binary") =>
		{
			if bytes.is_ascii() {
				// SAFETY: is_ascii() guarantees every byte is valid UTF-8.
				return JsVal::Str(unsafe { std::str::from_utf8_unchecked(bytes) }.to_owned());
			}
			bytes.iter().map(|&b| b as char).collect()
		}
		9 if encoding.eq_ignore_ascii_case("base64url") => {
			base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
		}
		_ => match std::str::from_utf8(bytes) {
			Ok(s) => s.to_owned(),
			Err(_) => String::from_utf8_lossy(bytes).into_owned(),
		},
	};
	JsVal::Str(s)
}

pub fn buffer_from(val: &JsVal, encoding: &str) -> Vec<u8> {
	match val {
		JsVal::Str(s) => encode_string(s, encoding),
		JsVal::Bytes(b) => b.clone(),
		JsVal::Array(items) => items.iter().map(|v| (v.as_i64() & 0xff) as u8).collect(),
		_ => val.as_bytes(),
	}
}

const HEX_LUT: [u8; 256] = {
	let mut t = [0u8; 256];
	let mut i = b'0';
	while i <= b'9' {
		t[i as usize] = 1;
		i += 1;
	}
	let mut i = b'a';
	while i <= b'f' {
		t[i as usize] = 1;
		i += 1;
	}
	let mut i = b'A';
	while i <= b'F' {
		t[i as usize] = 1;
		i += 1;
	}
	t
};

const B64_LUT: [u8; 256] = {
	let mut t = [0xffu8; 256];
	let mut i = 0u8;
	while i < 26 {
		t[(b'A' + i) as usize] = i;
		t[(b'a' + i) as usize] = 26 + i;
		i += 1;
	}
	let mut i = 0u8;
	while i < 10 {
		t[(b'0' + i) as usize] = 52 + i;
		i += 1;
	}
	t[b'+' as usize] = 62;
	t[b'/' as usize] = 63;
	t
};

const B64URL_LUT: [u8; 256] = {
	let mut t = [0xffu8; 256];
	let mut i = 0u8;
	while i < 26 {
		t[(b'A' + i) as usize] = i;
		t[(b'a' + i) as usize] = 26 + i;
		i += 1;
	}
	let mut i = 0u8;
	while i < 10 {
		t[(b'0' + i) as usize] = 52 + i;
		i += 1;
	}
	t[b'-' as usize] = 62;
	t[b'_' as usize] = 63;
	t
};

#[inline]
fn hex_byte_len(s: &str) -> usize {
	let t = s.trim_ascii().as_bytes();
	if t.len() % 2 != 0 {
		return 0;
	}
	if t.iter().all(|&b| HEX_LUT[b as usize] != 0) {
		t.len() / 2
	} else {
		0
	}
}

#[inline]
fn base64_byte_len(s: &str) -> usize {
	let t = s.trim_ascii().as_bytes();
	if t.is_empty() || t.len() % 4 != 0 {
		return 0;
	}
	let pad = if t.ends_with(b"==") {
		2
	} else if t.ends_with(b"=") {
		1
	} else {
		0
	};
	let body = &t[..t.len() - pad];
	if !body.iter().all(|&b| B64_LUT[b as usize] < 64) {
		return 0;
	}
	if pad == 1 && (B64_LUT[body[body.len() - 1] as usize] & 0x03) != 0 {
		return 0;
	}
	if pad == 2 && (B64_LUT[body[body.len() - 1] as usize] & 0x0f) != 0 {
		return 0;
	}
	(t.len() / 4) * 3 - pad
}

#[inline]
fn base64url_byte_len(s: &str) -> usize {
	let mut t = s.trim_ascii().as_bytes();
	while t.last() == Some(&b'=') {
		t = &t[..t.len() - 1];
	}
	if t.is_empty() {
		return 0;
	}
	let rem = t.len() % 4;
	if rem == 1 || !t.iter().all(|&b| B64URL_LUT[b as usize] < 64) {
		return 0;
	}
	if rem == 2 && (B64URL_LUT[t[t.len() - 1] as usize] & 0x0f) != 0 {
		return 0;
	}
	if rem == 3 && (B64URL_LUT[t[t.len() - 1] as usize] & 0x03) != 0 {
		return 0;
	}
	(t.len() / 4) * 3
		+ match rem {
			0 => 0,
			2 => 1,
			_ => 2,
		}
}

pub fn byte_length(val: &JsVal, encoding: &str) -> usize {
	match val {
		JsVal::Str(s) => match encoding.len() {
			3 if encoding.eq_ignore_ascii_case("hex") => hex_byte_len(s),
			5 if encoding.eq_ignore_ascii_case("ascii") => {
				if s.is_ascii() {
					s.len()
				} else {
					s.chars().count()
				}
			}
			6 if encoding.eq_ignore_ascii_case("base64") => base64_byte_len(s),
			6 if encoding.eq_ignore_ascii_case("latin1")
				|| encoding.eq_ignore_ascii_case("binary") =>
			{
				if s.is_ascii() {
					s.len()
				} else {
					s.chars().count()
				}
			}
			9 if encoding.eq_ignore_ascii_case("base64url") => base64url_byte_len(s),
			_ => s.len(),
		},
		JsVal::Bytes(b) => b.len(),
		JsVal::Array(items) => items.len(),
		_ => val.as_bytes().len(),
	}
}

pub fn swap16(bytes: &mut [u8]) -> Result<(), String> {
	if !bytes.len().is_multiple_of(2) {
		return Err("RangeError: Buffer size must be a multiple of 16-bits".to_owned());
	}
	for chunk in bytes.chunks_exact_mut(2) {
		chunk.swap(0, 1);
	}
	Ok(())
}

pub fn swap32(bytes: &mut [u8]) -> Result<(), String> {
	if !bytes.len().is_multiple_of(4) {
		return Err("RangeError: Buffer size must be a multiple of 32-bits".to_owned());
	}
	for chunk in bytes.chunks_exact_mut(4) {
		let w = u32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]).swap_bytes();
		chunk.copy_from_slice(&w.to_ne_bytes());
	}
	Ok(())
}

pub fn read_uint16_le(bytes: &[u8], off: usize) -> Result<u16, String> {
	let s = bytes.get(off..off + 2).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(u16::from_le_bytes([s[0], s[1]]))
}

pub fn read_uint16_be(bytes: &[u8], off: usize) -> Result<u16, String> {
	let s = bytes.get(off..off + 2).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(u16::from_be_bytes([s[0], s[1]]))
}

pub fn read_uint32_le(bytes: &[u8], off: usize) -> Result<u32, String> {
	let s = bytes.get(off..off + 4).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

pub fn read_uint32_be(bytes: &[u8], off: usize) -> Result<u32, String> {
	let s = bytes.get(off..off + 4).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

pub fn read_float_le(bytes: &[u8], off: usize) -> Result<f32, String> {
	let s = bytes.get(off..off + 4).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(f32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

pub fn swap64(bytes: &mut [u8]) -> Result<(), String> {
	if !bytes.len().is_multiple_of(8) {
		return Err("RangeError: Buffer size must be a multiple of 64-bits".to_owned());
	}
	for chunk in bytes.chunks_exact_mut(8) {
		let w = u64::from_ne_bytes([
			chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
		])
		.swap_bytes();
		chunk.copy_from_slice(&w.to_ne_bytes());
	}
	Ok(())
}

pub fn read_double_le(bytes: &[u8], off: usize) -> Result<f64, String> {
	let s = bytes.get(off..off + 8).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

pub fn read_double_be(bytes: &[u8], off: usize) -> Result<f64, String> {
	let s = bytes.get(off..off + 8).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(f64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

pub fn write_uint8(bytes: &mut [u8], value: u8, off: usize) -> Result<usize, String> {
	let slot = bytes.get_mut(off).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	*slot = value;
	Ok(off + 1)
}

pub fn write_uint16_le(bytes: &mut [u8], value: u16, off: usize) -> Result<usize, String> {
	let s = bytes.get_mut(off..off + 2).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	s.copy_from_slice(&value.to_le_bytes());
	Ok(off + 2)
}

pub fn write_uint32_le(bytes: &mut [u8], value: u32, off: usize) -> Result<usize, String> {
	let s = bytes.get_mut(off..off + 4).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	s.copy_from_slice(&value.to_le_bytes());
	Ok(off + 4)
}

pub fn read_float_be(bytes: &[u8], off: usize) -> Result<f32, String> {
	let s = bytes.get(off..off + 4).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
	Ok(f32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

pub fn index_of(haystack: &[u8], needle: &[u8], offset: usize) -> i64 {
	if needle.is_empty() {
		return offset.min(haystack.len()) as i64;
	}
	if offset >= haystack.len() || needle.len() > haystack.len() - offset {
		return -1;
	}
	let sub = &haystack[offset..];
	let first = needle[0];
	if needle.len() == 1 {
		return sub
			.iter()
			.position(|&b| b == first)
			.map(|p| (offset + p) as i64)
			.unwrap_or(-1);
	}
	let limit = sub.len() - needle.len() + 1;
	let mut pos = 0;
	while pos < limit {
		let Some(rel) = sub[pos..limit].iter().position(|&b| b == first) else {
			return -1;
		};
		let idx = pos + rel;
		if &sub[idx..idx + needle.len()] == needle {
			return (offset + idx) as i64;
		}
		pos = idx + 1;
	}
	-1
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"poolSize" => Ok(JsVal::Number(POOL_SIZE as f64)),
		"from" => {
			let v = args.first().unwrap_or(&JsVal::Undefined);
			let enc = args
				.get(1)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("utf8"));
			Ok(JsVal::Bytes(buffer_from(v, &enc)))
		}
		"alloc" | "allocUnsafe" => {
			let size = args.first().map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			let fill = args.get(1).map(|v| (v.as_i64() & 0xff) as u8).unwrap_or(0);
			Ok(JsVal::Bytes(vec![fill; size]))
		}
		"concat" => {
			let limit = args.get(1).and_then(|v| match v {
				JsVal::Number(n) => Some((*n).max(0.0) as usize),
				_ => None,
			});
			let mut out = Vec::new();
			if let Some(JsVal::Array(list)) = args.first() {
				let mut total: usize = 0;
				for item in list {
					let len = match item {
						JsVal::Bytes(b) => b.len(),
						JsVal::Str(s) => s.len(),
						JsVal::Array(items) => items.len(),
						JsVal::Undefined | JsVal::Null => 0,
						JsVal::Number(_) | JsVal::Bool(_) => 1,
						_ => item.as_bytes().len(),
					};
					total = total.saturating_add(len);
				}
				if let Some(max) = limit {
					total = total.min(max);
				}
				out.reserve(total);
				for item in list {
					if out.len() >= total {
						break;
					}
					let rem = total - out.len();
					match item {
						JsVal::Bytes(b) => {
							let n = b.len().min(rem);
							out.extend_from_slice(&b[..n]);
						}
						JsVal::Str(s) => {
							let bytes = s.as_bytes();
							let n = bytes.len().min(rem);
							out.extend_from_slice(&bytes[..n]);
						}
						_ => {
							let bytes = item.as_bytes();
							let n = bytes.len().min(rem);
							out.extend_from_slice(&bytes[..n]);
						}
					}
				}
			}
			Ok(JsVal::Bytes(out))
		}
		"byteLength" => {
			let enc = args
				.get(1)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("utf8"));
			let len = match args.first() {
				Some(v) => byte_length(v, &enc),
				None => 0,
			};
			Ok(JsVal::Number(len as f64))
		}
		"isBuffer" => Ok(JsVal::Bool(matches!(args.first(), Some(JsVal::Bytes(_))))),
		"compare" => {
			let a = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let b = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let ord = match a.as_ref().cmp(b.as_ref()) {
				std::cmp::Ordering::Less => -1.0,
				std::cmp::Ordering::Equal => 0.0,
				std::cmp::Ordering::Greater => 1.0,
			};
			Ok(JsVal::Number(ord))
		}
		"toString" => {
			let bytes = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let enc = args
				.get(1)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("utf8"));
			Ok(decode_bytes(&bytes, &enc))
		}
		"equals" => {
			let a = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let b = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			Ok(JsVal::Bool(a.as_ref() == b.as_ref()))
		}
		"slice" | "subarray" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let len = b.len() as i64;
			let start = args.get(1).map(JsVal::as_i64).unwrap_or(0);
			let end = args.get(2).map(JsVal::as_i64).unwrap_or(len);
			let s = if start < 0 { (len + start).max(0) } else { start.min(len) } as usize;
			let e = if end < 0 { (len + end).max(0) } else { end.min(len) } as usize;
			Ok(JsVal::Bytes(if s < e { b[s..e].to_vec() } else { Vec::new() }))
		}
		"indexOf" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let n = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(2).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(index_of(&b, &n, off) as f64))
		}
		"includes" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let n = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			Ok(JsVal::Bool(index_of(&b, &n, 0) >= 0))
		}
		"swap16" => {
			let mut b = args.first().map(JsVal::as_bytes).unwrap_or_default();
			swap16(&mut b)?;
			Ok(JsVal::Bytes(b))
		}
		"swap32" => {
			let mut b = args.first().map(JsVal::as_bytes).unwrap_or_default();
			swap32(&mut b)?;
			Ok(JsVal::Bytes(b))
		}
		"readUInt8" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			let v = *b.get(off).ok_or_else(|| "RangeError: Index out of range".to_owned())?;
			Ok(JsVal::Number(v as f64))
		}
		"readUInt16LE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_uint16_le(&b, off)? as f64))
		}
		"readUInt16BE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_uint16_be(&b, off)? as f64))
		}
		"readUInt32LE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_uint32_le(&b, off)? as f64))
		}
		"readUInt32BE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_uint32_be(&b, off)? as f64))
		}
		"readFloatLE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_float_le(&b, off)? as f64))
		}
		"readFloatBE" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let off = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			Ok(JsVal::Number(read_float_be(&b, off)? as f64))
		}
		other => Err(super::method_not_a_function("Buffer", other)),
	}
}
