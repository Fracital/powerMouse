//! STomp WireProtocol v1 (`SW\x01`) binary encoder/decoder, pure-Rust LZ4 block
//! codec, WebSocket frame helpers, and RGBA8 PNG encoder.
//!
//! Matches `src/vdom/WireProtocol.ts`, `native/stomp-remote-worker/rw_server.c`,
//! `native/stomp-remote-worker/rw_bootstrap.js`, and `native/stomp-render/PROTOCOL.md`.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;

pub const WIRE_MAGIC_0: u8 = 0x53; // 'S'
pub const WIRE_MAGIC_1: u8 = 0x57; // 'W'
pub const WIRE_VERSION: u8 = 1;
pub const WIRE_HEADER_BYTES: usize = 12;

pub const WIRE_FLAG_HAS_PORTS: u8 = 1 << 1; // 0x02
pub const WIRE_FLAG_LZ4: u8 = 1 << 2; // 0x04

pub const WIRE_OP_INIT: u8 = 0x01;
pub const WIRE_OP_READY: u8 = 0x02;
pub const WIRE_OP_LOAD_HTML: u8 = 0x03;
pub const WIRE_OP_EVAL: u8 = 0x04;
pub const WIRE_OP_EVAL_RESULT: u8 = 0x05;
pub const WIRE_OP_MUTATIONS: u8 = 0x06;
pub const WIRE_OP_EVENT: u8 = 0x07;
pub const WIRE_OP_CHILD_FRAME_CREATE: u8 = 0x08;
pub const WIRE_OP_CHILD_FRAME_NAVIGATE: u8 = 0x09;
pub const WIRE_OP_CHILD_FRAME_REMOVE: u8 = 0x0a;
pub const WIRE_OP_PORT_CONNECT: u8 = 0x0b;
pub const WIRE_OP_PORT_DISCONNECT: u8 = 0x0c;
pub const WIRE_OP_POST_MESSAGE: u8 = 0x0d;
pub const WIRE_OP_BROADCAST: u8 = 0x0e;
pub const WIRE_OP_PING: u8 = 0x0f;
pub const WIRE_OP_PONG: u8 = 0x10;
pub const WIRE_OP_DISPOSE: u8 = 0x11;
pub const WIRE_OP_ERROR: u8 = 0x12;
pub const WIRE_OP_NAVIGATE: u8 = 0x13;
pub const WIRE_OP_LAYOUT_SYNC: u8 = 0x14;
pub const WIRE_OP_SYNC_DIALOG: u8 = 0x15;
pub const WIRE_OP_MEDIA_CMD: u8 = 0x16;
pub const WIRE_OP_MEDIA_EVENT: u8 = 0x17;
pub const WIRE_OP_CANVAS_FRAME: u8 = 0x18;
pub const WIRE_OP_SYNC_LAYOUT: u8 = 0x19;
pub const WIRE_OP_CANVAS_TRANSFER: u8 = 0x1a;
pub const WIRE_OP_WS_CMD: u8 = 0x1b;
pub const WIRE_OP_WS_EVENT: u8 = 0x1c;
pub const WIRE_OP_CUSTOM: u8 = 0x7f;

pub const MAX_WIRE_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_WIRE_DEPTH: u32 = 64;

pub const TAG_UNDEFINED: u8 = 0x00;
pub const TAG_NULL: u8 = 0x01;
pub const TAG_FALSE: u8 = 0x02;
pub const TAG_TRUE: u8 = 0x03;
pub const TAG_INT32: u8 = 0x04;
pub const TAG_FLOAT64: u8 = 0x05;
pub const TAG_STRING: u8 = 0x06;
pub const TAG_STRING_REF: u8 = 0x07;
pub const TAG_BYTES: u8 = 0x08;
pub const TAG_ARRAY: u8 = 0x09;
pub const TAG_OBJECT: u8 = 0x0a;

pub fn wire_opcode_name(opcode: u8) -> &'static str {
	match opcode {
		WIRE_OP_INIT => "INIT",
		WIRE_OP_READY => "READY",
		WIRE_OP_LOAD_HTML => "LOAD_HTML",
		WIRE_OP_EVAL => "EVAL",
		WIRE_OP_EVAL_RESULT => "EVAL_RESULT",
		WIRE_OP_MUTATIONS => "MUTATIONS",
		WIRE_OP_EVENT => "EVENT",
		WIRE_OP_CHILD_FRAME_CREATE => "CHILD_FRAME_CREATE",
		WIRE_OP_CHILD_FRAME_NAVIGATE => "CHILD_FRAME_NAVIGATE",
		WIRE_OP_CHILD_FRAME_REMOVE => "CHILD_FRAME_REMOVE",
		WIRE_OP_PORT_CONNECT => "PORT_CONNECT",
		WIRE_OP_PORT_DISCONNECT => "PORT_DISCONNECT",
		WIRE_OP_POST_MESSAGE => "POST_MESSAGE",
		WIRE_OP_BROADCAST => "BROADCAST",
		WIRE_OP_PING => "PING",
		WIRE_OP_PONG => "PONG",
		WIRE_OP_DISPOSE => "DISPOSE",
		WIRE_OP_ERROR => "ERROR",
		WIRE_OP_NAVIGATE => "NAVIGATE",
		WIRE_OP_LAYOUT_SYNC => "LAYOUT_SYNC",
		WIRE_OP_SYNC_DIALOG => "SYNC_DIALOG",
		WIRE_OP_MEDIA_CMD => "MEDIA_CMD",
		WIRE_OP_MEDIA_EVENT => "MEDIA_EVENT",
		WIRE_OP_CANVAS_FRAME => "CANVAS_FRAME",
		WIRE_OP_SYNC_LAYOUT => "SYNC_LAYOUT",
		WIRE_OP_CANVAS_TRANSFER => "CANVAS_TRANSFER",
		WIRE_OP_WS_CMD => "WS_CMD",
		WIRE_OP_WS_EVENT => "WS_EVENT",
		WIRE_OP_CUSTOM => "CUSTOM",
		_ => "UNKNOWN",
	}
}

pub fn is_wire_frame(buf: &[u8]) -> bool {
	buf.len() >= WIRE_HEADER_BYTES
		&& buf[0] == WIRE_MAGIC_0
		&& buf[1] == WIRE_MAGIC_1
		&& buf[2] == WIRE_VERSION
}

// ---------------------------------------------------------------------------
// Pure-Rust raw LZ4 block compressor and decompressor (matches vdom_core::lz4)
// ---------------------------------------------------------------------------

const LZ4_HASH_BITS: usize = 12;
const LZ4_HASH_SIZE: usize = 1 << LZ4_HASH_BITS;
const LZ4_MIN_MATCH: usize = 4;
const LZ4_LAST_LITERALS: usize = 5;
const LZ4_MFLIMIT: usize = 12;
const LZ4_MAX_OFFSET: usize = 65535;

#[inline]
fn lz4_hash4(data: &[u8], pos: usize) -> usize {
	let v = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
	(v.wrapping_mul(2654435761u32) >> (32 - LZ4_HASH_BITS)) as usize
}

#[inline]
fn lz4_write_len(out: &mut Vec<u8>, mut extra: usize) {
	while extra >= 255 {
		out.push(255);
		extra -= 255;
	}
	out.push(extra as u8);
}

fn lz4_emit_literals(out: &mut Vec<u8>, lits: &[u8]) {
	let lit_len = lits.len();
	let token_lit = lit_len.min(15) as u8;
	out.push(token_lit << 4);
	if lit_len >= 15 {
		lz4_write_len(out, lit_len - 15);
	}
	out.extend_from_slice(lits);
}

#[inline]
fn lz4_match_length(src: &[u8], candidate: usize, ip: usize, match_limit: usize) -> usize {
	let max_ml = match_limit - ip;
	let c = &src[candidate + LZ4_MIN_MATCH..candidate + max_ml];
	let p = &src[ip + LZ4_MIN_MATCH..match_limit];
	let mut ml = LZ4_MIN_MATCH;
	let mut ci = c.chunks_exact(8);
	let mut pi = p.chunks_exact(8);
	for (cb, pb) in (&mut ci).zip(&mut pi) {
		let cw = u64::from_le_bytes(cb.try_into().unwrap());
		let pw = u64::from_le_bytes(pb.try_into().unwrap());
		let diff = cw ^ pw;
		if diff != 0 {
			return ml + (diff.trailing_zeros() >> 3) as usize;
		}
		ml += 8;
	}
	for (&cb, &pb) in ci.remainder().iter().zip(pi.remainder()) {
		if cb != pb {
			return ml;
		}
		ml += 1;
	}
	ml
}

/// Compresses `src` into a raw LZ4 block (no frame header).
pub fn lz4_compress_block(src: &[u8]) -> Vec<u8> {
	let n = src.len();
	let mut out = Vec::with_capacity(n + (n / 255) + 16);
	if n < LZ4_MFLIMIT {
		lz4_emit_literals(&mut out, src);
		return out;
	}

	let mut table = [0u32; LZ4_HASH_SIZE];
	let mut anchor = 0usize;
	let mut ip = 0usize;
	let match_limit = n - LZ4_LAST_LITERALS;
	let mf_limit = n - LZ4_MFLIMIT;

	while ip <= mf_limit {
		let mut search_match = 64usize;
		let mut found = false;

		while ip <= mf_limit {
			let h = lz4_hash4(src, ip);
			let candidate = table[h] as usize;
			table[h] = ip as u32;
			if ip > candidate
				&& ip - candidate <= LZ4_MAX_OFFSET
				&& candidate + LZ4_MIN_MATCH <= n
				&& src[candidate..candidate + 4] == src[ip..ip + 4]
			{
				let lit_len = ip - anchor;
				let ml = lz4_match_length(src, candidate, ip, match_limit);
				let token_lit = lit_len.min(15) as u8;
				let token_match = (ml - LZ4_MIN_MATCH).min(15) as u8;
				out.push((token_lit << 4) | token_match);
				if lit_len >= 15 {
					lz4_write_len(&mut out, lit_len - 15);
				}
				out.extend_from_slice(&src[anchor..ip]);
				let offset = (ip - candidate) as u16;
				out.extend_from_slice(&offset.to_le_bytes());
				if ml - LZ4_MIN_MATCH >= 15 {
					lz4_write_len(&mut out, ml - LZ4_MIN_MATCH - 15);
				}
				ip += ml;
				anchor = ip;
				if ip > 2 && ip - 2 <= mf_limit {
					let h2 = lz4_hash4(src, ip - 2);
					table[h2] = (ip - 2) as u32;
				}
				found = true;
				break;
			}
			search_match += 1;
			let step = search_match >> 6;
			ip += step;
		}
		if !found {
			break;
		}
	}

	lz4_emit_literals(&mut out, &src[anchor..]);
	out
}

/// Decompresses a raw LZ4 block into at most `max_output_bytes`.
pub fn lz4_decompress_block(src: &[u8], max_output_bytes: usize) -> Result<Vec<u8>, String> {
	let mut out = Vec::with_capacity(src.len().saturating_mul(2).min(max_output_bytes));
	let mut ip = 0usize;
	let n = src.len();

	while ip < n {
		let token = src[ip];
		ip += 1;

		let mut lit_len = (token >> 4) as usize;
		if lit_len == 15 {
			loop {
				if ip >= n {
					return Err("lz4 truncated literal length".to_string());
				}
				let b = src[ip] as usize;
				ip += 1;
				lit_len = lit_len
					.checked_add(b)
					.ok_or_else(|| "lz4 literal length overflow".to_string())?;
				if b != 255 {
					break;
				}
			}
		}

		let lit_end = ip
			.checked_add(lit_len)
			.ok_or_else(|| "lz4 literal end overflow".to_string())?;
		if lit_end > n {
			return Err("lz4 truncated literals".to_string());
		}
		let new_len = out
			.len()
			.checked_add(lit_len)
			.ok_or_else(|| "lz4 output overflow".to_string())?;
		if new_len > max_output_bytes {
			return Err(format!(
				"lz4 output exceeds limit: {} > {}",
				new_len, max_output_bytes
			));
		}
		out.extend_from_slice(&src[ip..lit_end]);
		ip = lit_end;

		if ip >= n {
			break;
		}

		if ip + 2 > n {
			return Err("lz4 truncated match offset".to_string());
		}
		let offset = u16::from_le_bytes([src[ip], src[ip + 1]]) as usize;
		ip += 2;
		if offset == 0 || offset > out.len() {
			return Err(format!(
				"lz4 invalid match offset {} (out len {})",
				offset,
				out.len()
			));
		}

		let mut match_len = (token & 0x0f) as usize + LZ4_MIN_MATCH;
		if (token & 0x0f) == 15 {
			loop {
				if ip >= n {
					return Err("lz4 truncated match length".to_string());
				}
				let b = src[ip] as usize;
				ip += 1;
				match_len = match_len
					.checked_add(b)
					.ok_or_else(|| "lz4 match length overflow".to_string())?;
				if b != 255 {
					break;
				}
			}
		}

		let new_len = out
			.len()
			.checked_add(match_len)
			.ok_or_else(|| "lz4 output overflow".to_string())?;
		if new_len > max_output_bytes {
			return Err(format!(
				"lz4 output exceeds limit: {} > {}",
				new_len, max_output_bytes
			));
		}

		let start = out.len() - offset;
		if offset >= match_len {
			out.extend_from_within(start..start + match_len);
		} else if offset == 1 {
			let byte = out[start];
			out.resize(out.len() + match_len, byte);
		} else {
			out.reserve(match_len);
			let mut copied = offset;
			out.extend_from_within(start..start + offset);
			while copied < match_len {
				let chunk = copied.min(match_len - copied);
				out.extend_from_within(start..start + chunk);
				copied += chunk;
			}
		}
	}

	Ok(out)
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireValue {
	Undefined,
	Null,
	Bool(bool),
	Int32(i32),
	Float64(f64),
	String(String),
	Bytes(Vec<u8>),
	Array(Vec<WireValue>),
	Object(BTreeMap<String, WireValue>),
}

impl WireValue {
	pub fn as_str(&self) -> Option<&str> {
		match self {
			WireValue::String(s) => Some(s.as_str()),
			_ => None,
		}
	}

	pub fn as_i32(&self) -> Option<i32> {
		match self {
			WireValue::Int32(v) => Some(*v),
			WireValue::Float64(v) => Some(*v as i32),
			_ => None,
		}
	}

	pub fn as_bool(&self) -> Option<bool> {
		match self {
			WireValue::Bool(b) => Some(*b),
			_ => None,
		}
	}

	pub fn as_bytes(&self) -> Option<&[u8]> {
		match self {
			WireValue::Bytes(b) => Some(b.as_slice()),
			_ => None,
		}
	}

	pub fn as_object(&self) -> Option<&BTreeMap<String, WireValue>> {
		match self {
			WireValue::Object(m) => Some(m),
			_ => None,
		}
	}
}

#[derive(Debug, Clone)]
pub struct WireMessage {
	pub flags: u8,
	pub opcode: u8,
	pub seq: u16,
	pub raw_len: u32,
	pub wire_len: usize,
	pub payload: WireValue,
}

impl WireMessage {
	pub fn is_compressed(&self) -> bool {
		(self.flags & WIRE_FLAG_LZ4) != 0
	}
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct DirtyRect {
	pub x: i32,
	pub y: i32,
	pub w: i32,
	pub h: i32,
}

struct Reader<'a> {
	buf: &'a [u8],
	pos: usize,
	strings: Vec<String>,
}

impl<'a> Reader<'a> {
	fn new(buf: &'a [u8], start: usize) -> Self {
		Self {
			buf,
			pos: start,
			strings: Vec::new(),
		}
	}

	fn read_u8(&mut self) -> Result<u8, String> {
		if self.pos >= self.buf.len() {
			return Err(format!("unexpected EOF at offset {}", self.pos));
		}
		let b = self.buf[self.pos];
		self.pos += 1;
		Ok(b)
	}

	fn read_varuint(&mut self) -> Result<u32, String> {
		let mut v: u32 = 0;
		let mut shift: u32 = 0;
		loop {
			let b = self.read_u8()?;
			if shift == 28 && (b & 0xf0) != 0 {
				return Err("varuint overflow".to_string());
			}
			v |= ((b & 0x7f) as u32) << shift;
			if (b & 0x80) == 0 {
				return Ok(v);
			}
			shift += 7;
		}
	}

	fn read_zigzag(&mut self) -> Result<i32, String> {
		let zz = self.read_varuint()?;
		let signed = ((zz >> 1) as i32) ^ -((zz & 1) as i32);
		Ok(signed)
	}

	fn read_bytes_slice(&mut self, n: usize) -> Result<&'a [u8], String> {
		let end = self
			.pos
			.checked_add(n)
			.ok_or_else(|| "length overflow".to_string())?;
		if end > self.buf.len() {
			return Err(format!(
				"truncated slice: need {} bytes at {}, len={}",
				n,
				self.pos,
				self.buf.len()
			));
		}
		let s = &self.buf[self.pos..end];
		self.pos = end;
		Ok(s)
	}

	fn read_string_body(&mut self) -> Result<String, String> {
		let n = self.read_varuint()? as usize;
		let slice = self.read_bytes_slice(n)?;
		let s = String::from_utf8_lossy(slice).into_owned();
		// UTF-16 code unit count is always <= UTF-8 byte length (1->1, 2->1, 3->1, 4->2).
		if s.len() <= 256 || s.encode_utf16().count() <= 256 {
			self.strings.push(s.clone());
		}
		Ok(s)
	}

	fn read_string_tagged(&mut self) -> Result<String, String> {
		let tag = self.read_u8()?;
		match tag {
			TAG_STRING_REF => {
				let idx = self.read_varuint()? as usize;
				self.strings
					.get(idx)
					.cloned()
					.ok_or_else(|| format!("string ref {} out of bounds", idx))
			}
			TAG_STRING => self.read_string_body(),
			other => Err(format!("expected string tag, got 0x{other:02x}")),
		}
	}

	fn read_value(&mut self) -> Result<WireValue, String> {
		self.read_value_depth(0)
	}

	fn read_value_depth(&mut self, depth: u32) -> Result<WireValue, String> {
		if depth >= MAX_WIRE_DEPTH {
			return Err(format!("wire nesting depth exceeds limit {MAX_WIRE_DEPTH}"));
		}
		let tag = self.read_u8()?;
		match tag {
			TAG_UNDEFINED => Ok(WireValue::Undefined),
			TAG_NULL => Ok(WireValue::Null),
			TAG_FALSE => Ok(WireValue::Bool(false)),
			TAG_TRUE => Ok(WireValue::Bool(true)),
			TAG_INT32 => Ok(WireValue::Int32(self.read_zigzag()?)),
			TAG_FLOAT64 => {
				let raw = self.read_bytes_slice(8)?;
				let arr: [u8; 8] = raw.try_into().map_err(|_| "f64 slice error".to_string())?;
				Ok(WireValue::Float64(f64::from_le_bytes(arr)))
			}
			TAG_STRING => Ok(WireValue::String(self.read_string_body()?)),
			TAG_STRING_REF => {
				let idx = self.read_varuint()? as usize;
				let s = self
					.strings
					.get(idx)
					.cloned()
					.ok_or_else(|| format!("string ref {} out of bounds", idx))?;
				Ok(WireValue::String(s))
			}
			TAG_BYTES => {
				let n = self.read_varuint()? as usize;
				let slice = self.read_bytes_slice(n)?;
				Ok(WireValue::Bytes(slice.to_vec()))
			}
			TAG_ARRAY => {
				let n = self.read_varuint()? as usize;
				let mut arr = Vec::with_capacity(n.min(4096));
				for _ in 0..n {
					arr.push(self.read_value_depth(depth + 1)?);
				}
				Ok(WireValue::Array(arr))
			}
			TAG_OBJECT => {
				let n = self.read_varuint()? as usize;
				let mut obj = BTreeMap::new();
				for _ in 0..n {
					let k = self.read_string_tagged()?;
					let v = self.read_value_depth(depth + 1)?;
					obj.insert(k, v);
				}
				Ok(WireValue::Object(obj))
			}
			other => Err(format!(
				"unsupported wire tag 0x{other:02x} at offset {}",
				self.pos - 1
			)),
		}
	}
}

struct Writer {
	buf: Vec<u8>,
	strings: HashMap<String, u32>,
}

impl Writer {
	fn new() -> Self {
		Self {
			buf: Vec::with_capacity(256),
			strings: HashMap::new(),
		}
	}

	fn write_u8(&mut self, b: u8) {
		self.buf.push(b);
	}

	fn write_varuint(&mut self, mut n: u32) {
		while n >= 0x80 {
			self.buf.push(((n & 0x7f) as u8) | 0x80);
			n >>= 7;
		}
		self.buf.push(n as u8);
	}

	fn write_zigzag(&mut self, v: i32) {
		let zz = ((v << 1) ^ (v >> 31)) as u32;
		self.write_varuint(zz);
	}

	fn write_string_interned(&mut self, s: &str) {
		if s.len() <= 256 || s.encode_utf16().count() <= 256 {
			if let Some(&idx) = self.strings.get(s) {
				self.write_u8(TAG_STRING_REF);
				self.write_varuint(idx);
				return;
			}
			let idx = self.strings.len() as u32;
			self.strings.insert(s.to_owned(), idx);
		}
		self.write_u8(TAG_STRING);
		self.write_varuint(s.len() as u32);
		self.buf.extend_from_slice(s.as_bytes());
	}

	fn write_value(&mut self, val: &WireValue) {
		match val {
			WireValue::Undefined => self.write_u8(TAG_UNDEFINED),
			WireValue::Null => self.write_u8(TAG_NULL),
			WireValue::Bool(false) => self.write_u8(TAG_FALSE),
			WireValue::Bool(true) => self.write_u8(TAG_TRUE),
			WireValue::Int32(v) => {
				self.write_u8(TAG_INT32);
				self.write_zigzag(*v);
			}
			WireValue::Float64(v) => {
				self.write_u8(TAG_FLOAT64);
				self.buf.extend_from_slice(&v.to_le_bytes());
			}
			WireValue::String(s) => self.write_string_interned(s),
			WireValue::Bytes(b) => {
				self.write_u8(TAG_BYTES);
				self.write_varuint(b.len() as u32);
				self.buf.extend_from_slice(b);
			}
			WireValue::Array(items) => {
				self.write_u8(TAG_ARRAY);
				self.write_varuint(items.len() as u32);
				for item in items {
					self.write_value(item);
				}
			}
			WireValue::Object(map) => {
				self.write_u8(TAG_OBJECT);
				self.write_varuint(map.len() as u32);
				for (k, v) in map {
					self.write_string_interned(k);
					self.write_value(v);
				}
			}
		}
	}
}

pub fn encode_wire_message(
	opcode: u8,
	payload: &WireValue,
	seq: u16,
	compress: bool,
) -> Result<Vec<u8>, String> {
	let encoded_body: Vec<u8>;
	let raw_body: &[u8] = match (opcode, payload) {
		(WIRE_OP_MUTATIONS, WireValue::Bytes(b)) => b.as_slice(),
		_ => {
			let mut w = Writer::new();
			w.write_value(payload);
			encoded_body = w.buf;
			&encoded_body
		}
	};
	let raw_len = u32::try_from(raw_body.len())
		.map_err(|_| format!("wire payload too large: {} bytes", raw_body.len()))?;

	let mut flags: u8 = 0;
	let compressed_body: Vec<u8>;
	let body: &[u8] = if compress {
		let compressed = lz4_compress_block(raw_body);
		if compressed.len() < raw_body.len() {
			flags |= WIRE_FLAG_LZ4;
			compressed_body = compressed;
			&compressed_body
		} else {
			raw_body
		}
	} else {
		raw_body
	};

	let mut frame = Vec::with_capacity(WIRE_HEADER_BYTES + body.len());
	frame.push(WIRE_MAGIC_0);
	frame.push(WIRE_MAGIC_1);
	frame.push(WIRE_VERSION);
	frame.push(flags);
	frame.push(opcode);
	frame.push(0);
	frame.extend_from_slice(&seq.to_le_bytes());
	frame.extend_from_slice(&raw_len.to_le_bytes());
	frame.extend_from_slice(body);
	Ok(frame)
}

pub fn decode_wire_message(buf: &[u8]) -> Result<WireMessage, String> {
	if buf.len() < WIRE_HEADER_BYTES {
		return Err(format!("wire frame too short: {} bytes", buf.len()));
	}
	if buf[0] != WIRE_MAGIC_0 || buf[1] != WIRE_MAGIC_1 || buf[2] != WIRE_VERSION {
		return Err(format!(
			"bad wire header magic/version: {:02x} {:02x} {:02x}",
			buf[0], buf[1], buf[2]
		));
	}
	let flags = buf[3];
	let opcode = buf[4];
	let seq = u16::from_le_bytes([buf[6], buf[7]]);
	let raw_len = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
	let raw_len_usize = raw_len as usize;
	if raw_len_usize > MAX_WIRE_DECOMPRESSED_BYTES {
		return Err(format!(
			"wire decompressed length exceeds limit: {} > {}",
			raw_len_usize, MAX_WIRE_DECOMPRESSED_BYTES
		));
	}

	let body_slice = &buf[WIRE_HEADER_BYTES..];
	let decoded_body: Cow<'_, [u8]> = if (flags & WIRE_FLAG_LZ4) != 0 {
		let inflated = lz4_decompress_block(body_slice, raw_len_usize)?;
		if inflated.len() != raw_len_usize {
			return Err(format!(
				"wire LZ4 decompressed length mismatch: got {}, expected {}",
				inflated.len(),
				raw_len_usize
			));
		}
		Cow::Owned(inflated)
	} else {
		if body_slice.len() != raw_len_usize {
			return Err(format!(
				"wire payload length mismatch: got {}, expected {}",
				body_slice.len(),
				raw_len_usize
			));
		}
		Cow::Borrowed(body_slice)
	};

	let payload = if opcode == WIRE_OP_MUTATIONS {
		WireValue::Bytes(decoded_body.into_owned())
	} else {
		let mut reader = Reader::new(&decoded_body, 0);
		reader.read_value()?
	};
	Ok(WireMessage {
		flags,
		opcode,
		seq,
		raw_len,
		wire_len: buf.len(),
		payload,
	})
}

// ---------------------------------------------------------------------------
// WebSocket RFC 6455 frame encode/parse helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsFrame {
	pub fin: bool,
	pub opcode: u8,
	pub payload: Vec<u8>,
}

/// Encodes a single WebSocket frame. Pass `mask = Some([m0,m1,m2,m3])` for
/// client-to-server frames or `None` for unmasked server-to-client frames.
pub fn ws_encode_frame(fin: bool, opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
	let mut frame = Vec::with_capacity(14 + payload.len());
	let b0 = if fin { 0x80 } else { 0x00 } | (opcode & 0x0f);
	let mask_bit = if mask.is_some() { 0x80 } else { 0x00 };
	frame.push(b0);
	if payload.len() < 126 {
		frame.push(mask_bit | (payload.len() as u8));
	} else if payload.len() <= 0xffff {
		frame.push(mask_bit | 126);
		frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
	} else {
		frame.push(mask_bit | 127);
		frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
	}
	if let Some(m) = mask {
		frame.extend_from_slice(&m);
		let m64 = u64::from_ne_bytes([m[0], m[1], m[2], m[3], m[0], m[1], m[2], m[3]]);
		let mut chunks = payload.chunks_exact(8);
		for c in &mut chunks {
			let w = u64::from_ne_bytes(c.try_into().unwrap()) ^ m64;
			frame.extend_from_slice(&w.to_ne_bytes());
		}
		for (i, &b) in chunks.remainder().iter().enumerate() {
			frame.push(b ^ m[i & 3]);
		}
	} else {
		frame.extend_from_slice(payload);
	}
	frame
}

/// Parses one complete WebSocket frame from the front of `buf`.
/// Returns `Ok(Some((frame, consumed_bytes)))`, `Ok(None)` if more bytes are
/// needed, or `Err` on malformed/overflowing frame length.
pub fn ws_parse_frame(buf: &[u8]) -> Result<Option<(WsFrame, usize)>, String> {
	if buf.len() < 2 {
		return Ok(None);
	}
	let fin = (buf[0] & 0x80) != 0;
	let opcode = buf[0] & 0x0f;
	let masked = (buf[1] & 0x80) != 0;
	let mut plen = (buf[1] & 0x7f) as usize;
	let mut off = 2usize;

	if plen == 126 {
		if buf.len() < 4 {
			return Ok(None);
		}
		plen = u16::from_be_bytes([buf[2], buf[3]]) as usize;
		off = 4;
	} else if plen == 127 {
		if buf.len() < 10 {
			return Ok(None);
		}
		let mut arr = [0u8; 8];
		arr.copy_from_slice(&buf[2..10]);
		let len64 = u64::from_be_bytes(arr);
		plen = usize::try_from(len64)
			.map_err(|_| format!("websocket frame length overflow: {len64}"))?;
		off = 10;
	}

	let mask_len = if masked { 4usize } else { 0usize };
	let total = off
		.checked_add(mask_len)
		.and_then(|v| v.checked_add(plen))
		.ok_or_else(|| "websocket frame size overflow".to_string())?;
	if buf.len() < total {
		return Ok(None);
	}

	let mut payload = buf[off + mask_len..total].to_vec();
	if masked {
		let m = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
		let m64 = u64::from_ne_bytes([m[0], m[1], m[2], m[3], m[0], m[1], m[2], m[3]]);
		let mut chunks = payload.chunks_exact_mut(8);
		for c in &mut chunks {
			let w = u64::from_ne_bytes((&*c).try_into().unwrap()) ^ m64;
			c.copy_from_slice(&w.to_ne_bytes());
		}
		for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
			*b ^= m[i & 3];
		}
	}

	Ok(Some((
		WsFrame {
			fin,
			opcode,
			payload,
		},
		total,
	)))
}

pub fn parse_dirty_rects(bytes: &[u8]) -> Vec<DirtyRect> {
	let mut rects = Vec::with_capacity(bytes.len() / 16);
	for chunk in bytes.chunks_exact(16) {
		let x = i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
		let y = i32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
		let w = i32::from_le_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);
		let h = i32::from_le_bytes([chunk[12], chunk[13], chunk[14], chunk[15]]);
		rects.push(DirtyRect { x, y, w, h });
	}
	rects
}

pub fn inflate_zlib(data: &[u8]) -> Result<Vec<u8>, String> {
	let dec = ZlibDecoder::new(data);
	let mut out = Vec::new();
	let limit = (MAX_WIRE_DECOMPRESSED_BYTES as u64) + 1;
	dec.take(limit)
		.read_to_end(&mut out)
		.map_err(|e| format!("zlib inflate failed: {e}"))?;
	if out.len() > MAX_WIRE_DECOMPRESSED_BYTES {
		return Err(format!(
			"zlib output exceeds limit: > {MAX_WIRE_DECOMPRESSED_BYTES} bytes"
		));
	}
	Ok(out)
}

fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
	out.extend_from_slice(&(data.len() as u32).to_be_bytes());
	out.extend_from_slice(chunk_type);
	out.extend_from_slice(data);
	let mut hasher = crc32fast::Hasher::new();
	hasher.update(chunk_type);
	hasher.update(data);
	out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

pub fn encode_png_rgba(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
	if width == 0 || height == 0 {
		return Err("png dimensions must be non-zero".to_string());
	}
	let row_bytes = (width as usize)
		.checked_mul(4)
		.ok_or_else(|| "width overflow".to_string())?;
	let needed = row_bytes
		.checked_mul(height as usize)
		.ok_or_else(|| "height overflow".to_string())?;
	if rgba.len() < needed {
		return Err(format!(
			"rgba buffer too small: got {} bytes, need {} ({}x{}x4)",
			rgba.len(),
			needed,
			width,
			height
		));
	}

	let raw_len = row_bytes
		.checked_add(1)
		.and_then(|r| r.checked_mul(height as usize))
		.ok_or_else(|| "png buffer size overflow".to_string())?;
	let mut enc = ZlibEncoder::new(Vec::with_capacity(raw_len / 2 + 64), Compression::new(6));
	let filter_byte = [0u8];
	for y in 0..(height as usize) {
		enc.write_all(&filter_byte)
			.map_err(|e| format!("png deflate write failed: {e}"))?;
		let start = y * row_bytes;
		enc.write_all(&rgba[start..start + row_bytes])
			.map_err(|e| format!("png deflate write failed: {e}"))?;
	}
	let idat = enc
		.finish()
		.map_err(|e| format!("png deflate finish failed: {e}"))?;

	let mut ihdr = [0u8; 13];
	ihdr[0..4].copy_from_slice(&width.to_be_bytes());
	ihdr[4..8].copy_from_slice(&height.to_be_bytes());
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type RGBA

	let mut png = Vec::with_capacity(8 + 25 + 12 + idat.len() + 12);
	png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
	push_png_chunk(&mut png, b"IHDR", &ihdr);
	push_png_chunk(&mut png, b"IDAT", &idat);
	push_png_chunk(&mut png, b"IEND", &[]);
	Ok(png)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn lz4_roundtrip_empty_small_and_repetitive() {
		let empty: &[u8] = &[];
		let tiny: &[u8] = b"hi";
		let short: &[u8] = b"hello world";
		let rle = vec![b'A'; 512];
		let rep = b"stomp-wire-v1-lz4-payload-".repeat(256);

		for sample in [empty, tiny, short, rle.as_slice(), rep.as_slice()] {
			let comp = lz4_compress_block(sample);
			let dec = lz4_decompress_block(&comp, sample.len().max(16)).expect("decompress ok");
			assert_eq!(dec, sample);
		}

		// Highly repetitive input should compress smaller than raw.
		assert!(lz4_compress_block(&rep).len() < rep.len());
	}

	#[test]
	fn lz4_roundtrip_large_and_incompressible() {
		let mut large = Vec::with_capacity(96 * 1024);
		for i in 0..(96 * 1024) {
			large.push(((i * 31 + (i >> 8) * 17) & 0xff) as u8);
		}
		let comp = lz4_compress_block(&large);
		let dec = lz4_decompress_block(&comp, large.len()).expect("large decompress ok");
		assert_eq!(dec, large);

		// Pseudo-random incompressible bytes (xorshift32).
		let mut state: u32 = 0x1234_5678;
		let mut noise = Vec::with_capacity(2048);
		for _ in 0..2048 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			noise.push(state as u8);
		}
		let comp_noise = lz4_compress_block(&noise);
		let dec_noise = lz4_decompress_block(&comp_noise, noise.len()).expect("noise roundtrip");
		assert_eq!(dec_noise, noise);
	}

	#[test]
	fn lz4_rejects_corrupt_and_overflow() {
		// Truncated literal length continuation (token lit=15, no extra byte).
		assert!(lz4_decompress_block(&[0xf0], 64).is_err());
		// Truncated literals (claims 4 literals, provides 2).
		assert!(lz4_decompress_block(&[0x40, b'a', b'b'], 64).is_err());
		// Truncated match offset (only 1 byte after literals).
		assert!(lz4_decompress_block(&[0x20, b'a', b'b', 0x01], 64).is_err());
		// Zero match offset.
		assert!(lz4_decompress_block(&[0x20, b'a', b'b', 0x00, 0x00], 64).is_err());
		// Match offset larger than output buffer.
		assert!(lz4_decompress_block(&[0x20, b'a', b'b', 0x05, 0x00], 64).is_err());
		// Truncated match length continuation (token match=15, no extra byte).
		assert!(lz4_decompress_block(&[0x2f, b'a', b'b', 0x01, 0x00], 64).is_err());
		// Output limit overflow.
		let sample = vec![b'z'; 128];
		let comp = lz4_compress_block(&sample);
		assert!(lz4_decompress_block(&comp, 32).is_err());
		assert!(lz4_decompress_block(&comp, 127).is_err());
		assert_eq!(lz4_decompress_block(&comp, 128).unwrap(), sample);
	}

	#[test]
	fn wire_raw_roundtrip_all_types() {
		let mut inner = BTreeMap::new();
		inner.insert("kind".to_string(), WireValue::String("PAINT_FRAME".to_string()));
		inner.insert("frameId".to_string(), WireValue::Int32(42));
		inner.insert("delta".to_string(), WireValue::Int32(-12345));
		inner.insert("zero".to_string(), WireValue::Int32(0));
		inner.insert("ratio".to_string(), WireValue::Float64(2.5));
		inner.insert("full".to_string(), WireValue::Bool(true));
		inner.insert("partial".to_string(), WireValue::Bool(false));
		inner.insert("empty".to_string(), WireValue::Null);
		inner.insert("missing".to_string(), WireValue::Undefined);
		inner.insert("data".to_string(), WireValue::Bytes(vec![1, 2, 3, 4, 255]));
		inner.insert(
			"tags".to_string(),
			WireValue::Array(vec![
				WireValue::String("PAINT_FRAME".to_string()), // hits string interning
				WireValue::String("alpha".to_string()),
			]),
		);
		let payload = WireValue::Object(inner);

		let raw = encode_wire_message(WIRE_OP_CUSTOM, &payload, 0x1234, false).expect("encode ok");
		assert!(is_wire_frame(&raw));
		assert_eq!(raw[0], WIRE_MAGIC_0);
		assert_eq!(raw[1], WIRE_MAGIC_1);
		assert_eq!(raw[2], WIRE_VERSION);
		assert_eq!(raw[3] & WIRE_FLAG_LZ4, 0);

		let msg = decode_wire_message(&raw).expect("decode ok");
		assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
		assert_eq!(msg.seq, 0x1234);
		assert!(!msg.is_compressed());
		assert_eq!(msg.wire_len, raw.len());
		assert_eq!(msg.raw_len as usize, raw.len() - WIRE_HEADER_BYTES);
		assert_eq!(msg.payload, payload);
	}

	#[test]
	fn wire_lz4_roundtrip_object_and_mutations() {
		let mut obj = BTreeMap::new();
		obj.insert("kind".to_string(), WireValue::String("SNAPSHOT".to_string()));
		obj.insert("html".to_string(), WireValue::String("<div>hello world</div>".repeat(100)));
		let payload = WireValue::Object(obj);

		let frame = encode_wire_message(WIRE_OP_CUSTOM, &payload, 7, true).expect("encode lz4 ok");
		assert!(is_wire_frame(&frame));
		assert_ne!(frame[3] & WIRE_FLAG_LZ4, 0);

		let msg = decode_wire_message(&frame).expect("decode lz4 ok");
		assert!(msg.is_compressed());
		assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
		assert_eq!(msg.seq, 7);
		assert!(msg.wire_len < WIRE_HEADER_BYTES + (msg.raw_len as usize));
		assert_eq!(msg.payload, payload);

		// MUTATIONS raw binary body with LZ4.
		let mut_bytes = vec![0xaa, 0xbb, 0xcc, 0xdd].repeat(200);
		let mut_payload = WireValue::Bytes(mut_bytes);
		let mut_frame =
			encode_wire_message(WIRE_OP_MUTATIONS, &mut_payload, 99, true).expect("mut encode ok");
		assert_ne!(mut_frame[3] & WIRE_FLAG_LZ4, 0);
		let mut_msg = decode_wire_message(&mut_frame).expect("mut decode ok");
		assert_eq!(mut_msg.opcode, WIRE_OP_MUTATIONS);
		assert_eq!(mut_msg.seq, 99);
		assert_eq!(mut_msg.payload, mut_payload);
	}

	#[test]
	fn wire_rejects_bad_headers_and_corrupt_lz4() {
		assert!(!is_wire_frame(&[WIRE_MAGIC_0, WIRE_MAGIC_1, WIRE_VERSION]));
		assert!(decode_wire_message(&[0u8; 5]).is_err());

		let mut bad_magic = [0u8; WIRE_HEADER_BYTES];
		bad_magic[0] = b'X';
		bad_magic[1] = b'Y';
		bad_magic[2] = WIRE_VERSION;
		assert!(decode_wire_message(&bad_magic).is_err());

		let mut bad_ver = [0u8; WIRE_HEADER_BYTES];
		bad_ver[0] = WIRE_MAGIC_0;
		bad_ver[1] = WIRE_MAGIC_1;
		bad_ver[2] = 9;
		assert!(decode_wire_message(&bad_ver).is_err());

		// Raw length mismatch.
		let mut raw_mismatch =
			encode_wire_message(WIRE_OP_PING, &WireValue::Null, 1, false).unwrap();
		raw_mismatch[8] = 99;
		assert!(decode_wire_message(&raw_mismatch).is_err());

		// Decompressed length mismatch on LZ4 frame.
		let big = WireValue::String("repeat-me-".repeat(200));
		let mut lz4_mismatch = encode_wire_message(WIRE_OP_CUSTOM, &big, 1, true).unwrap();
		assert_ne!(lz4_mismatch[3] & WIRE_FLAG_LZ4, 0);
		let bad_len: u32 = 10;
		lz4_mismatch[8..12].copy_from_slice(&bad_len.to_le_bytes());
		assert!(decode_wire_message(&lz4_mismatch).is_err());

		// Corrupt LZ4 body.
		let mut lz4_corrupt = encode_wire_message(WIRE_OP_CUSTOM, &big, 1, true).unwrap();
		lz4_corrupt.truncate(WIRE_HEADER_BYTES + 1);
		lz4_corrupt[WIRE_HEADER_BYTES] = 0xf0;
		assert!(decode_wire_message(&lz4_corrupt).is_err());

		// Exceeds MAX_WIRE_DECOMPRESSED_BYTES.
		let mut huge_len = [0u8; WIRE_HEADER_BYTES];
		huge_len[0] = WIRE_MAGIC_0;
		huge_len[1] = WIRE_MAGIC_1;
		huge_len[2] = WIRE_VERSION;
		huge_len[3] = WIRE_FLAG_LZ4;
		let too_big = (MAX_WIRE_DECOMPRESSED_BYTES as u32) + 1;
		huge_len[8..12].copy_from_slice(&too_big.to_le_bytes());
		assert!(decode_wire_message(&huge_len).is_err());
	}

	#[test]
	fn ws_frame_encode_parse_lengths_and_masking() {
		let mask = [0x37, 0xfa, 0x21, 0x3d];
		for (len, op) in [(0usize, 0x09u8), (125, 0x01), (126, 0x02), (65535, 0x02), (65536, 0x02)] {
			let payload: Vec<u8> = (0..len).map(|i| (i & 0xff) as u8).collect();
			for m in [None, Some(mask)] {
				let encoded = ws_encode_frame(true, op, &payload, m);
				// Truncated buffer should return Ok(None).
				assert!(ws_parse_frame(&encoded[..1]).unwrap().is_none());
				if encoded.len() > 2 {
					assert!(ws_parse_frame(&encoded[..encoded.len() - 1]).unwrap().is_none());
				}
				let (parsed, consumed) = ws_parse_frame(&encoded).unwrap().expect("complete frame");
				assert_eq!(consumed, encoded.len());
				assert!(parsed.fin);
				assert_eq!(parsed.opcode, op);
				assert_eq!(parsed.payload, payload);
			}
		}

		// Close frame with trailing data leaves trailing bytes unconsumed.
		let mut stream = ws_encode_frame(true, 0x08, &[0x03, 0xe8], None);
		stream.extend_from_slice(&ws_encode_frame(true, 0x0a, b"pong", None));
		let (f1, n1) = ws_parse_frame(&stream).unwrap().unwrap();
		assert_eq!(f1.opcode, 0x08);
		assert_eq!(f1.payload, vec![0x03, 0xe8]);
		let (f2, n2) = ws_parse_frame(&stream[n1..]).unwrap().unwrap();
		assert_eq!(n1 + n2, stream.len());
		assert_eq!(f2.opcode, 0x0a);
		assert_eq!(f2.payload, b"pong");

		// Unaligned 8-byte masking remainders (0..=15 bytes) match exact bytewise XOR.
		for len in 0usize..=15 {
			let payload: Vec<u8> = (0..len).map(|i| (i * 19 + 3) as u8).collect();
			let encoded = ws_encode_frame(true, 0x02, &payload, Some(mask));
			let (parsed, consumed) = ws_parse_frame(&encoded).unwrap().unwrap();
			assert_eq!(consumed, encoded.len());
			assert_eq!(parsed.payload, payload);
		}

		// 64-bit frame length exceeding usize/address space must return Err cleanly.
		let mut overflow_len = [0u8; 10];
		overflow_len[0] = 0x82;
		overflow_len[1] = 127;
		overflow_len[2..10].copy_from_slice(&u64::MAX.to_be_bytes());
		assert!(ws_parse_frame(&overflow_len).is_err());
	}

	#[test]
	fn wire_rejects_overflowing_5byte_varuint() {
		// 5-byte varuint with bits above bit 31 set in the 5th byte.
		let mut r = Reader::new(&[0x80, 0x80, 0x80, 0x80, 0x10], 0);
		assert!(r.read_varuint().is_err());
		// Max valid u32 varuint (0xffff_ffff).
		let mut r_ok = Reader::new(&[0xff, 0xff, 0xff, 0xff, 0x0f], 0);
		assert_eq!(r_ok.read_varuint().unwrap(), u32::MAX);
	}

	#[test]
	fn wire_rejects_deeply_nested_values() {
		// 80 levels of nested single-element arrays exceeds MAX_WIRE_DEPTH (64).
		let mut buf = Vec::with_capacity(161);
		for _ in 0..80 {
			buf.push(TAG_ARRAY);
			buf.push(1);
		}
		buf.push(TAG_NULL);
		let mut r = Reader::new(&buf, 0);
		let err = r.read_value().unwrap_err();
		assert!(err.contains("nesting depth"), "unexpected err: {err}");
	}

	#[test]
	fn wire_parsers_survive_adversarial_fuzz_without_panic() {
		let mut state: u32 = 0xdead_beef;
		let mut next_u32 = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut buf = Vec::with_capacity(128);
		for i in 0..5000u32 {
			let len = (next_u32() % 96) as usize;
			buf.clear();
			for _ in 0..len {
				buf.push(next_u32() as u8);
			}
			// Inject valid headers on a subset so inner TLV/LZ4 decoders get hit deeply.
			if i % 4 == 0 && buf.len() >= WIRE_HEADER_BYTES {
				buf[0] = WIRE_MAGIC_0;
				buf[1] = WIRE_MAGIC_1;
				buf[2] = WIRE_VERSION;
				buf[3] = if (i & 8) != 0 { WIRE_FLAG_LZ4 } else { 0 };
				let raw_len = (buf.len() - WIRE_HEADER_BYTES) as u32;
				buf[8..12].copy_from_slice(&raw_len.to_le_bytes());
			}
			let _ = lz4_decompress_block(&buf, 4096);
			let _ = decode_wire_message(&buf);
			let _ = ws_parse_frame(&buf);
			let _ = inflate_zlib(&buf);
			let _ = parse_dirty_rects(&buf);
		}
		// Every prefix truncation of a valid LZ4 wire message must error cleanly.
		let mut obj = BTreeMap::new();
		obj.insert("k".to_string(), WireValue::String("hello-".repeat(80)));
		obj.insert("n".to_string(), WireValue::Int32(-99));
		let valid = encode_wire_message(WIRE_OP_CUSTOM, &WireValue::Object(obj), 3, true).unwrap();
		for cut in 0..valid.len() {
			assert!(decode_wire_message(&valid[..cut]).is_err());
		}
		// Oversized PNG dimensions must error instead of panicking or overflowing.
		assert!(encode_png_rgba(u32::MAX, 2, &[]).is_err());
		assert!(encode_png_rgba(2, u32::MAX, &[]).is_err());
	}

	#[test]
	fn encode_png_rgba_chunks_crc_and_pixel_roundtrip() {
		for (w, h) in [(1u32, 1u32), (7, 5), (64, 32)] {
			let rgba: Vec<u8> = (0..(w * h * 4) as usize)
				.map(|i| i.wrapping_mul(37) as u8)
				.collect();
			let png = encode_png_rgba(w, h, &rgba).expect("png encode ok");
			assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

			let mut pos = 8usize;
			let mut idat = Vec::new();
			let mut saw_ihdr = false;
			let mut saw_iend = false;
			while pos < png.len() {
				let len = u32::from_be_bytes([png[pos], png[pos + 1], png[pos + 2], png[pos + 3]])
					as usize;
				let chunk_type = &png[pos + 4..pos + 8];
				let data = &png[pos + 8..pos + 8 + len];
				let stored_crc = u32::from_be_bytes([
					png[pos + 8 + len],
					png[pos + 9 + len],
					png[pos + 10 + len],
					png[pos + 11 + len],
				]);
				let mut hasher = crc32fast::Hasher::new();
				hasher.update(chunk_type);
				hasher.update(data);
				assert_eq!(stored_crc, hasher.finalize(), "CRC mismatch for {w}x{h}");

				match chunk_type {
					b"IHDR" => {
						saw_ihdr = true;
						assert_eq!(len, 13);
						assert_eq!(u32::from_be_bytes([data[0], data[1], data[2], data[3]]), w);
						assert_eq!(u32::from_be_bytes([data[4], data[5], data[6], data[7]]), h);
						assert_eq!(data[8], 8);
						assert_eq!(data[9], 6);
					}
					b"IDAT" => idat.extend_from_slice(data),
					b"IEND" => {
						saw_iend = true;
						assert_eq!(len, 0);
					}
					_ => panic!("unexpected PNG chunk"),
				}
				pos += 12 + len;
			}
			assert!(saw_ihdr && saw_iend && pos == png.len());

			let raw = inflate_zlib(&idat).expect("idat inflate ok");
			let row_bytes = (w * 4) as usize;
			assert_eq!(raw.len(), (row_bytes + 1) * (h as usize));
			for y in 0..(h as usize) {
				let rs = y * (row_bytes + 1);
				assert_eq!(raw[rs], 0);
				assert_eq!(&raw[rs + 1..rs + 1 + row_bytes], &rgba[y * row_bytes..(y + 1) * row_bytes]);
			}
		}
	}

	#[test]
	fn wire_string_interning_multibyte_utf8_and_emoji_roundtrip() {
		let repeated_emoji = "🎉中文🚀".repeat(2);
		let long_utf8 = "é".repeat(140); // 280 UTF-8 bytes, 140 UTF-16 code units (<= 256)
		let payload = WireValue::Array(vec![
			WireValue::String(repeated_emoji.clone()),
			WireValue::String(repeated_emoji),
			WireValue::String(long_utf8.clone()),
			WireValue::String(long_utf8),
		]);
		let frame = encode_wire_message(WIRE_OP_CUSTOM, &payload, 7, false).expect("encode ok");
		let msg = decode_wire_message(&frame).expect("decode ok");
		assert_eq!(msg.payload, payload);
	}

	#[test]
	fn wire_decode_rejects_truncated_inputs_and_png_bounds() {
		assert!(decode_wire_message(&[]).is_err());
		assert!(decode_wire_message(&[1, 2, 3]).is_err());
		let mut truncated = encode_wire_message(
			WIRE_OP_CUSTOM,
			&WireValue::String("hello world".to_string()),
			11,
			false,
		)
		.expect("encode ok");
		truncated.pop();
		assert!(decode_wire_message(&truncated).is_err());

		// Varuint continuation cut off at EOF.
		let mut r = Reader::new(&[0x80, 0x80], 0);
		assert!(r.read_varuint().is_err());

		// PNG encoder rejects zero dimensions and mismatched RGBA buffer lengths.
		assert!(encode_png_rgba(0, 4, &[]).is_err());
		assert!(encode_png_rgba(4, 0, &[]).is_err());
		assert!(encode_png_rgba(2, 2, &[0u8; 4]).is_err());
	}

	#[test]
	fn wire_deterministic_150_roundtrips_and_ws_masks() {
		let mut state: u32 = 0xdead_beef;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		for i in 0..150u32 {
			let n = next();
			let text = format!("msg-{i}-🎉-{}", "x".repeat((n % 40) as usize));
			let raw_len = (n % 24) as usize;
			let bytes: Vec<u8> = (0..raw_len).map(|j| (n.wrapping_add(j as u32)) as u8).collect();
			let mut map = BTreeMap::new();
			map.insert("id".to_string(), WireValue::Int32(i as i32));
			map.insert("ok".to_string(), WireValue::Bool((i & 1) == 0));
			map.insert("text".to_string(), WireValue::String(text));
			map.insert("bytes".to_string(), WireValue::Bytes(bytes));
			map.insert("empty".to_string(), WireValue::Null);
			let payload = WireValue::Object(map);
			let use_lz4 = (i % 3) == 0;
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &payload, i as u16, use_lz4)
				.expect("encode ok");
			let msg = decode_wire_message(&frame).expect("decode ok");
			assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
			assert_eq!(msg.seq, i as u16);
			assert_eq!(msg.payload, payload);

			let mask = [n as u8, (n >> 8) as u8, (n >> 16) as u8, (n >> 24) as u8];
			let ws = ws_encode_frame(true, 2, &frame, Some(mask));
			let (parsed, consumed) = ws_parse_frame(&ws)
				.expect("ws parse ok")
				.expect("complete ws frame");
			assert_eq!(consumed, ws.len());
			assert_eq!(parsed.payload, frame);
		}
	}

	#[test]
	fn encode_png_rgba_varied_dims_colors_crc_and_overflow_checks() {
		let mut state: u32 = 0x517c_c1b7;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let dims = [
			(1u32, 1u32),
			(1, 17),
			(17, 1),
			(3, 5),
			(13, 7),
			(32, 16),
			(48, 9),
		];
		for (w, h) in dims {
			let len = (w as usize) * (h as usize) * 4;
			let rgba: Vec<u8> = (0..len).map(|_| next() as u8).collect();
			let png = encode_png_rgba(w, h, &rgba).expect("png encode ok");
			assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);

			let mut pos = 8usize;
			let mut idat = Vec::new();
			let mut saw_ihdr = false;
			let mut saw_iend = false;
			while pos < png.len() {
				let clen = u32::from_be_bytes([png[pos], png[pos + 1], png[pos + 2], png[pos + 3]]) as usize;
				let ctype = &png[pos + 4..pos + 8];
				let cdata = &png[pos + 8..pos + 8 + clen];
				let expected_crc = u32::from_be_bytes([
					png[pos + 8 + clen],
					png[pos + 9 + clen],
					png[pos + 10 + clen],
					png[pos + 11 + clen],
				]);
				let mut hasher = crc32fast::Hasher::new();
				hasher.update(ctype);
				hasher.update(cdata);
				assert_eq!(hasher.finalize(), expected_crc, "CRC mismatch on {ctype:?} {w}x{h}");
				match ctype {
					b"IHDR" => {
						saw_ihdr = true;
						assert_eq!(clen, 13);
						assert_eq!(u32::from_be_bytes([cdata[0], cdata[1], cdata[2], cdata[3]]), w);
						assert_eq!(u32::from_be_bytes([cdata[4], cdata[5], cdata[6], cdata[7]]), h);
					}
					b"IDAT" => idat.extend_from_slice(cdata),
					b"IEND" => {
						saw_iend = true;
						assert_eq!(clen, 0);
					}
					_ => panic!("unexpected chunk {ctype:?}"),
				}
				pos += 12 + clen;
			}
			assert!(saw_ihdr && saw_iend && pos == png.len());
			let raw = inflate_zlib(&idat).expect("idat inflate ok");
			let row_bytes = (w as usize) * 4;
			assert_eq!(raw.len(), (row_bytes + 1) * (h as usize));
			for y in 0..(h as usize) {
				let rs = y * (row_bytes + 1);
				assert_eq!(raw[rs], 0);
				assert_eq!(&raw[rs + 1..rs + 1 + row_bytes], &rgba[y * row_bytes..(y + 1) * row_bytes]);
			}
		}
		assert!(encode_png_rgba(0, 1, &[]).is_err());
		assert!(encode_png_rgba(1, 0, &[]).is_err());
		assert!(encode_png_rgba(u32::MAX, 1, &[]).is_err());
		assert!(encode_png_rgba(4, 4, &[0u8; 63]).is_err());
	}

	#[test]
	fn lz4_and_ws_frame_200_edge_cases_roundtrip() {
		let mut state: u32 = 0x0ddc_0ffe;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let ws_lens = [0usize, 1, 7, 15, 16, 125, 126, 127, 256, 512];
		for i in 0..200usize {
			let n = next();
			let len = if i < ws_lens.len() {
				ws_lens[i]
			} else {
				(n % 300) as usize
			};
			let period = ((n % 7) + 1) as usize;
			let src: Vec<u8> = (0..len)
				.map(|j| ((i + (j % period)) & 0xff) as u8)
				.collect();
			let comp = lz4_compress_block(&src);
			let dec = lz4_decompress_block(&comp, src.len()).expect("lz4 ok");
			assert_eq!(dec, src, "lz4 mismatch on iter {i} len {len}");
			if len > 0 {
				assert!(lz4_decompress_block(&comp, len - 1).is_err());
			}
			let mask = if (i & 1) == 0 {
				Some([n as u8, (n >> 8) as u8, (n >> 16) as u8, (n >> 24) as u8])
			} else {
				None
			};
			let ws = ws_encode_frame(true, 2, &comp, mask);
			let (parsed, consumed) = ws_parse_frame(&ws)
				.expect("ws ok")
				.expect("complete ws frame");
			assert_eq!(consumed, ws.len());
			assert_eq!(parsed.payload, comp);
		}
	}

	#[test]
	fn wire_200_nested_objects_arrays_floats_and_interned_strings() {
		let mut state: u32 = 0x1234_5678;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		for i in 0..200u32 {
			let n = next();
			let shared = format!("shared-tok-{}", i % 7);
			let fval = (i as f64) * 0.25 - 10.5;
			let mut inner = BTreeMap::new();
			inner.insert("s".to_string(), WireValue::String(shared.clone()));
			inner.insert("u".to_string(), WireValue::Undefined);
			inner.insert("f".to_string(), WireValue::Float64(fval));
			inner.insert("b".to_string(), WireValue::Bool((n & 1) == 0));

			let arr = WireValue::Array(vec![
				WireValue::String(shared.clone()),
				WireValue::String(shared),
				WireValue::Int32((n as i32) % 1000),
				WireValue::Null,
				WireValue::Bytes(vec![n as u8, (n >> 8) as u8, (i & 0xff) as u8]),
				WireValue::Object(inner),
			]);
			let mut root = BTreeMap::new();
			root.insert("items".to_string(), arr);
			root.insert("seq".to_string(), WireValue::Int32(i as i32));
			let payload = WireValue::Object(root);

			let frame = encode_wire_message(WIRE_OP_CUSTOM, &payload, i as u16, (i & 1) == 0)
				.expect("encode ok");
			let msg = decode_wire_message(&frame).expect("decode ok");
			assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
			assert_eq!(msg.seq, i as u16);
			assert_eq!(msg.payload, payload);
		}
	}

	#[test]
	fn wire_200_deep_nested_boundary_utf8_empty_key_roundtrip() {
		let mut state: u32 = 0x2468_ace1;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let utf8_samples = ["", "a", "cafe\u{0301}", "\u{4e2d}\u{6587}", "\u{1f600}\u{1f680}", "k\0v"];
		let boundary_ints = [i32::MIN, -1, 0, 1, 127, 128, i32::MAX];
		let boundary_floats = [0.0f64, -0.0f64, f64::MIN_POSITIVE, f64::MAX, f64::MIN, -12345.6789];
		for i in 0..200u32 {
			let n = next();
			let depth = 1 + ((n as usize) % 6);
			let s = utf8_samples[(n as usize) % utf8_samples.len()];
			let bi = boundary_ints[((n >> 4) as usize) % boundary_ints.len()];
			let bf = boundary_floats[((n >> 8) as usize) % boundary_floats.len()];
			let mut cur = WireValue::Object({
				let mut leaf = BTreeMap::new();
				leaf.insert("".to_string(), WireValue::String(s.to_string()));
				leaf.insert("i".to_string(), WireValue::Int32(bi));
				leaf.insert("f".to_string(), WireValue::Float64(bf));
				leaf.insert("e".to_string(), WireValue::Bytes(vec![]));
				leaf
			});
			for d in 0..depth {
				if (d & 1) == 0 {
					let mut m = BTreeMap::new();
					m.insert(if d == 0 { "".to_string() } else { format!("d{d}") }, cur);
					cur = WireValue::Object(m);
				} else {
					cur = WireValue::Array(vec![cur, WireValue::Null, WireValue::Undefined]);
				}
			}
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &cur, i as u16, (i & 1) == 0)
				.expect("encode ok");
			let msg = decode_wire_message(&frame).expect("decode ok");
			assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
			assert_eq!(msg.seq, i as u16);
			assert_eq!(msg.payload, cur);
		}
	}

	#[test]
	fn wire_200_mixed_opcode_seq_lz4_and_corrupt_trailer() {
		let mut state: u32 = 0x3c6e_f372;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let seqs = [0u16, 1, 127, 128, 255, 256, 32767, u16::MAX];
		for i in 0..200u32 {
			let n = next();
			let opcode = ((n % 6) as u8) + 1;
			let seq = seqs[((n >> 4) as usize) % seqs.len()].wrapping_add(i as u16);
			let use_lz4 = (i & 1) == 0;
			let rep = 1 + ((n >> 8) as usize % 64);
			let bytes = if (i & 2) == 0 {
				vec![(n & 0xff) as u8; rep]
			} else {
				(0..rep).map(|k| next().wrapping_add(k as u32) as u8).collect()
			};
			let payload = WireValue::Bytes(bytes);
			let frame = encode_wire_message(opcode, &payload, seq, use_lz4).expect("encode ok");
			let msg = decode_wire_message(&frame).expect("decode ok");
			assert_eq!(msg.opcode, opcode);
			assert_eq!(msg.seq, seq);
			assert_eq!(msg.payload, payload);

			let mut trunc = frame[..frame.len().saturating_sub(1)].to_vec();
			assert!(decode_wire_message(&trunc).is_err());
			trunc.clear();
			let mut corrupt = frame.clone();
			let last = corrupt.len() - 1;
			corrupt[last] ^= 0xff;
			let _ = decode_wire_message(&corrupt);
			let mut trailed = frame;
			trailed.push(0xaa);
			let _ = decode_wire_message(&trailed);
		}
	}

	#[test]
	fn ws_200_control_frag_mask_extended_length_boundaries() {
		let mut state: u32 = 0x4d59_5df4;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let lens = [0usize, 1, 125, 126, 127, 255, 256, 1024];
		let opcodes = [0u8, 1, 2, 8, 9, 10];
		for i in 0..200u32 {
			let n = next();
			let opcode = opcodes[(n as usize) % opcodes.len()];
			let is_control = opcode >= 8;
			let len = if is_control {
				(n as usize) % 126
			} else {
				lens[((n >> 4) as usize) % lens.len()]
			};
			let fin = if is_control { true } else { (i & 1) == 0 };
			let payload: Vec<u8> = (0..len).map(|k| next().wrapping_add(k as u32) as u8).collect();
			let mask = if (i & 2) == 0 {
				Some([n as u8, (n >> 8) as u8, (n >> 16) as u8, (n >> 24) as u8])
			} else {
				None
			};
			let frame = ws_encode_frame(fin, opcode, &payload, mask);
			let (parsed, consumed) = ws_parse_frame(&frame)
				.expect("ws ok")
				.expect("complete ws frame");
			assert_eq!(consumed, frame.len());
			assert_eq!(parsed.fin, fin);
			assert_eq!(parsed.opcode, opcode);
			assert_eq!(parsed.payload, payload);
			if !frame.is_empty() {
				let partial = ws_parse_frame(&frame[..frame.len() - 1]).expect("partial ok");
				assert!(partial.is_none());
			}
		}
	}

	#[test]
	fn wire_200_png_lz4_varuint_string_table_truncation_fuzz() {
		let mut state: u32 = 0x8a5c_d789;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		for i in 0..200u32 {
			let n = next();
			let mut raw = Vec::with_capacity(24);
			for _ in 0..(1 + (n as usize % 24)) {
				raw.push(next() as u8);
			}
			let _ = decode_wire_message(&raw);
			let _ = lz4_decompress_block(&raw, 64);
			let mut r = Reader::new(&raw, 0);
			let _ = r.read_varuint();
			if (i & 3) == 0 {
				let w = 1 + (n % 4);
				let h = 1 + ((n >> 4) % 4);
				let rgba = vec![(n & 0xff) as u8; (w * h * 4) as usize];
				let png = encode_png_rgba(w, h, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(png.len() > 24);
			}
		}
	}

	#[test]
	fn wire_200_boundary_headers_varuints_and_lz4_alloc_bounds() {
		let mut state: u32 = 0x3f2e_1d0c;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let prefixes: &[&[u8]] = &[
			&[0xff, 0xff, 0xff, 0xff, 0xff],
			&[0x80, 0x80, 0x80, 0x80, 0x0f],
			&[0x00, 0x00, 0x00, 0x00],
			b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR",
			&[0x53, 0x54, 0x01, 0x01],
			&[0xf0, 0xff, 0xff, 0xff],
		];
		for i in 0..200u32 {
			let n = next();
			let pfx = prefixes[(n as usize) % prefixes.len()];
			let mut buf = Vec::with_capacity(pfx.len() + 32);
			buf.extend_from_slice(pfx);
			for _ in 0..((n >> 4) as usize % 32) {
				buf.push(next() as u8);
			}
			let _ = decode_wire_message(&buf);
			let cap = 16 + ((i % 4) as usize * 32);
			if let Ok(out) = lz4_decompress_block(&buf, cap) {
				assert!(out.len() <= cap, "lz4 output exceeded cap on iter {i}");
			}
			let mut r = Reader::new(&buf, 0);
			let _ = r.read_varuint();
			let _ = ws_parse_frame(&buf);
		}
	}

	#[test]
	fn wire_200_special_floats_interned_strings_and_ws_cont_fuzz() {
		let mut state: u32 = 0x517c_c1b7;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 3.14159];
		let strs = ["", "a", "intern-tok", "\u{00e9}\u{4e2d}\u{1f600}"];
		for i in 0..200u32 {
			let n = next();
			let f = floats[(n as usize) % floats.len()];
			let s = strs[((n >> 4) as usize) % strs.len()];
			let mut m = BTreeMap::new();
			m.insert("f".to_string(), WireValue::Float64(f));
			m.insert("s1".to_string(), WireValue::String(s.to_string()));
			m.insert("s2".to_string(), WireValue::String(s.to_string()));
			let mut arr = vec![WireValue::Object(m), WireValue::Null];
			let depth = (n >> 8) as usize % 4;
			for _ in 0..depth {
				arr = vec![WireValue::Array(arr)];
			}
			let payload = WireValue::Array(arr);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &payload, i as u16, (i & 1) == 0)
				.expect("encode ok");
			let msg = decode_wire_message(&frame).expect("decode ok");
			assert_eq!(msg.opcode, WIRE_OP_CUSTOM);
			assert_eq!(msg.seq, i as u16);
			if !f.is_nan() {
				assert_eq!(msg.payload, payload);
			}
			let opcode = if (i & 1) == 0 { 0u8 } else { 9u8 };
			let fin = opcode == 9 || (i & 2) == 0;
			let ws_payload = [n as u8; 8];
			let ws = ws_encode_frame(fin, opcode, &ws_payload, None);
			let (parsed, consumed) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(consumed, ws.len());
			assert_eq!(parsed.opcode, opcode);
			assert_eq!(parsed.fin, fin);
		}
	}

	#[test]
	fn wire_200_png_dim_lz4_rollover_varuint5_ws_ctrl_fuzz() {
		let mut state: u32 = 0x6c8e_9cf5;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let bad_varuints: &[&[u8]] = &[
			&[0x80, 0x80, 0x80, 0x80, 0x10],
			&[0xff, 0xff, 0xff, 0xff, 0x7f],
			&[0x80, 0x80, 0x80, 0x80, 0x80],
			&[0x7f],
			&[0x80, 0x01],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				assert!(encode_png_rgba(0, 1, &[]).is_err());
				assert!(encode_png_rgba(1, 0, &[]).is_err());
			}
			let pat_len = 1 + ((n as usize) % 32);
			let src: Vec<u8> = (0..(pat_len * 3)).map(|k| ((k % pat_len) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			let dec = lz4_decompress_block(&comp, src.len()).expect("lz4 ok");
			assert_eq!(dec, src);
			let v = bad_varuints[((n >> 4) as usize) % bad_varuints.len()];
			let mut r = Reader::new(v, 0);
			let _ = r.read_varuint();
			let opcode = if (i & 1) == 0 { 8u8 } else { 10u8 };
			let mask = if (i & 2) == 0 { Some([n as u8, 1, 2, 3]) } else { None };
			let ws = ws_encode_frame(true, opcode, &[i as u8; 4], mask);
			let (parsed, consumed) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(consumed, ws.len());
			assert_eq!(parsed.opcode, opcode);
		}
	}

	#[test]
	fn wire_200_lz4_png_varuint_deep_nested_ws_frag_fuzz() {
		let mut state: u32 = 0x9e37_79b9;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		for i in 0..200u32 {
			let n = next();
			let mut raw = vec![0u8; 4 + ((n as usize) % 28)];
			for b in raw.iter_mut() {
				*b = next() as u8;
			}
			let cap = 8 + ((i % 4) as usize * 24);
			if let Ok(out) = lz4_decompress_block(&raw, cap) {
				assert!(out.len() <= cap, "lz4 output exceeded cap on iter {i}");
			}
			let _ = decode_wire_message(&raw);
			let mut r = Reader::new(&raw, 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let mut nested = WireValue::Int32(i as i32);
				for d in 0..4 {
					let mut m = BTreeMap::new();
					m.insert(format!("k{d}"), nested);
					nested = WireValue::Array(vec![WireValue::Object(m)]);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &nested, i as u16, true)
					.expect("encode ok");
				let dec = decode_wire_message(&frame).expect("decode ok");
				assert_eq!(dec.payload, nested);
			}
			let ws = ws_encode_frame((i & 1) == 0, if (i & 2) == 0 { 0 } else { 2 }, &raw[..4], Some([n as u8; 4]));
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &raw[..4]);
		}
	}

	#[test]
	fn wire_200_lz4_png_varuint_nested_floats_ws_ctrl_fuzz() {
		let mut state: u32 = 0x243f_6a88;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN];
		for i in 0..200u32 {
			let n = next();
			let mut raw = vec![0u8; 5 + ((n as usize) % 24)];
			for b in raw.iter_mut() {
				*b = next() as u8;
			}
			let cap = 8 + ((i % 5) as usize * 16);
			if let Ok(out) = lz4_decompress_block(&raw, cap) {
				assert!(out.len() <= cap, "lz4 output exceeded cap on iter {i}");
			}
			let _ = decode_wire_message(&raw);
			let mut r = Reader::new(&raw, 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[(n as usize) % floats.len()];
				let mut v = WireValue::Float64(f);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("n{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0)
					.expect("encode ok");
				let dec = decode_wire_message(&frame).expect("decode ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, if (i & 2) == 0 { 8 } else { 9 }, &raw[..4], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &raw[..4]);
		}
	}

	#[test]
	fn wire_200_wave204_png_lz4_varuint_nested_floats_ws_ctrl_fuzz() {
		let mut state: u32 = 0x2040_0204;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 1.5];
		let bad_v: &[&[u8]] = &[&[0x80, 0x80, 0x80, 0x80, 0x10], &[0xff, 0xff, 0xff, 0xff, 0x7f], &[0x7f]];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				assert!(encode_png_rgba(0, 2, &[]).is_err());
				assert!(encode_png_rgba(2, 0, &[]).is_err());
			}
			let pat = 1 + ((n as usize) % 24);
			let src: Vec<u8> = (0..(pat * 4)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let mut v = WireValue::Float64(f);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("w{d}"), v);
					v = WireValue::Array(vec![WireValue::Object(m)]);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, if (i & 2) == 0 { 8 } else { 10 }, &[i as u8; 6], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 6]);
		}
	}

	#[test]
	fn wire_200_wave210_png_lz4_varuint_intern_ws_frag_fuzz() {
		let mut state: u32 = 0x2100_0210;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let strs = ["", "tok", "\u{00e9}\u{4e2d}", "\u{1f680}"];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 16];
				let png = encode_png_rgba(2, 2, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
			}
			let pat = 1 + ((n as usize) % 20);
			let src: Vec<u8> = (0..(pat * 3)).map(|k| (k % pat) as u8).collect();
			let comp = lz4_compress_block(&src);
			assert!(lz4_decompress_block(&comp, src.len().saturating_sub(1)).is_err());
			let mut r = Reader::new(&[0xff, 0xff, 0xff, 0xff, 0x0f], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let s = strs[(n as usize) % strs.len()].to_string();
				let v = WireValue::Array(vec![WireValue::String(s.clone()), WireValue::String(s)]);
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				assert_eq!(decode_wire_message(&frame).expect("dec ok").payload, v);
			}
			let ws = ws_encode_frame((i & 1) == 0, if (i & 2) == 0 { 0 } else { 9 }, &[i as u8; 4], Some([n as u8; 4]));
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 4]);
		}
	}

	#[test]
	fn wire_200_wave216_png_lz4_varuint_nested_utf8_ws_fuzz() {
		let mut state: u32 = 0x2160_0216;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 42.25];
		let strs = ["", "k", "caf\u{00e9}", "\u{4e2d}\u{6587}", "\u{1f600}"];
		let bad_v: &[&[u8]] = &[
			&[0x80],
			&[0xff, 0xff, 0xff, 0xff, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x7f],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 16];
				let png = encode_png_rgba(2, 2, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(encode_png_rgba(2, 2, &rgba[..15]).is_err());
			}
			let pat = 1 + ((n as usize) % 24);
			let src: Vec<u8> = (0..(pat * 4)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			if !comp.is_empty() {
				let _ = lz4_decompress_block(&comp[..comp.len() - 1], src.len());
			}
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let s = strs[((n >> 8) as usize) % strs.len()].to_string();
				let mut v = WireValue::Array(vec![WireValue::Float64(f), WireValue::String(s.clone()), WireValue::String(s)]);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("n{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let opcode = match i % 4 { 0 => 0, 1 => 8, 2 => 9, _ => 10 };
			let fin = opcode != 0 || (i & 8) != 0;
			let ws = ws_encode_frame(fin, opcode, &[i as u8; 5], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 5]);
		}
	}

	#[test]
	fn wire_200_wave222_png_lz4_varuint_nested_utf8_ws_fuzz() {
		let mut state: u32 = 0x2220_0222;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 7.5];
		let strs = ["", "a", "na\u{00ef}ve", "\u{65e5}\u{672c}\u{8a9e}", "\u{1f680}"];
		let bad_v: &[&[u8]] = &[
			&[0x80, 0x80],
			&[0xff, 0xff, 0xff, 0xff, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x80],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 4];
				let png = encode_png_rgba(1, 1, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(encode_png_rgba(1, 1, &rgba[..3]).is_err());
			}
			let pat = 1 + ((n as usize) % 20);
			let src: Vec<u8> = (0..(pat * 5)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			if !comp.is_empty() {
				let _ = lz4_decompress_block(&comp[..comp.len() - 1], src.len());
			}
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let s = strs[((n >> 8) as usize) % strs.len()].to_string();
				let mut v = WireValue::Array(vec![WireValue::Float64(f), WireValue::String(s.clone()), WireValue::String(s)]);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("k{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let opcode = match i % 4 { 0 => 0, 1 => 8, 2 => 9, _ => 10 };
			let fin = opcode != 0 || (i & 4) != 0;
			let ws = ws_encode_frame(fin, opcode, &[i as u8; 3], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 3]);
		}
	}

	#[test]
	fn wire_200_wave228_png_lz4_varuint_nested_utf8_ws_fuzz() {
		let mut state: u32 = 0x2280_0228;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 19.25];
		let strs = ["", "z", "caf\u{00e9}", "\u{4e2d}\u{6587}", "\u{1f525}"];
		let bad_v: &[&[u8]] = &[
			&[0x80, 0x80, 0x80],
			&[0xff, 0xff, 0xff, 0xff, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x10],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 16];
				let png = encode_png_rgba(2, 2, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(encode_png_rgba(2, 2, &rgba[..15]).is_err());
			}
			let pat = 1 + ((n as usize) % 24);
			let src: Vec<u8> = (0..(pat * 4)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			if !comp.is_empty() {
				let _ = lz4_decompress_block(&comp[..comp.len() - 1], src.len());
			}
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let s = strs[((n >> 8) as usize) % strs.len()].to_string();
				let mut v = WireValue::Array(vec![WireValue::Float64(f), WireValue::String(s.clone()), WireValue::String(s)]);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("m{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let opcode = match i % 4 { 0 => 0, 1 => 8, 2 => 9, _ => 10 };
			let fin = opcode != 0 || (i & 4) != 0;
			let ws = ws_encode_frame(fin, opcode, &[i as u8; 4], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 4]);
		}
	}

	#[test]
	fn wire_200_wave234_png_lz4_varuint_nested_utf8_ws_fuzz() {
		let mut state: u32 = 0x2340_0234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 11.5];
		let strs = ["", "p", "caf\u{00e9}", "\u{4e2d}\u{6587}", "\u{1f31f}"];
		let bad_v: &[&[u8]] = &[
			&[0x80, 0x80, 0x80, 0x80],
			&[0xff, 0xff, 0xff, 0xff, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x20],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 16];
				let png = encode_png_rgba(2, 2, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(encode_png_rgba(2, 2, &rgba[..15]).is_err());
			}
			let pat = 1 + ((n as usize) % 24);
			let src: Vec<u8> = (0..(pat * 4)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			if !comp.is_empty() {
				let _ = lz4_decompress_block(&comp[..comp.len() - 1], src.len());
			}
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let s = strs[((n >> 8) as usize) % strs.len()].to_string();
				let mut v = WireValue::Array(vec![WireValue::Float64(f), WireValue::String(s.clone()), WireValue::String(s)]);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("q{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let opcode = match i % 4 { 0 => 0, 1 => 8, 2 => 9, _ => 10 };
			let fin = opcode != 0 || (i & 4) != 0;
			let ws = ws_encode_frame(fin, opcode, &[i as u8; 4], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 4]);
		}
	}

	#[test]
	fn wire_200_wave240_png_lz4_varuint_nested_utf8_ws_fuzz() {
		let mut state: u32 = 0x2400_0240;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let floats = [0.0f64, -0.0, f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 13.75];
		let strs = ["", "q", "caf\u{00e9}", "\u{4e2d}\u{6587}", "\u{1f60e}"];
		let bad_v: &[&[u8]] = &[
			&[0x80, 0x80, 0x80, 0x80, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x0f],
			&[0xff, 0xff, 0xff, 0xff, 0x40],
		];
		for i in 0..200u32 {
			let n = next();
			if (i & 3) == 0 {
				let rgba = vec![(n & 0xff) as u8; 16];
				let png = encode_png_rgba(2, 2, &rgba).expect("png ok");
				assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
				assert!(encode_png_rgba(2, 2, &rgba[..15]).is_err());
			}
			let pat = 1 + ((n as usize) % 24);
			let src: Vec<u8> = (0..(pat * 4)).map(|k| ((k % pat) as u8) ^ (i as u8)).collect();
			let comp = lz4_compress_block(&src);
			assert_eq!(lz4_decompress_block(&comp, src.len()).expect("lz4 ok"), src);
			if !comp.is_empty() {
				let _ = lz4_decompress_block(&comp[..comp.len() - 1], src.len());
			}
			let mut r = Reader::new(bad_v[(n as usize) % bad_v.len()], 0);
			let _ = r.read_varuint();
			if (i & 7) == 0 {
				let f = floats[((n >> 4) as usize) % floats.len()];
				let s = strs[((n >> 8) as usize) % strs.len()].to_string();
				let mut v = WireValue::Array(vec![WireValue::Float64(f), WireValue::String(s.clone()), WireValue::String(s)]);
				for d in 0..3 {
					let mut m = BTreeMap::new();
					m.insert(format!("r{d}"), v);
					v = WireValue::Object(m);
				}
				let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, true).expect("enc ok");
				let dec = decode_wire_message(&frame).expect("dec ok");
				if !f.is_nan() {
					assert_eq!(dec.payload, v);
				}
			}
			let mask = if (i & 1) == 0 { Some([n as u8; 4]) } else { None };
			let opcode = match i % 4 { 0 => 0, 1 => 8, 2 => 9, _ => 10 };
			let fin = opcode != 0 || (i & 4) != 0;
			let ws = ws_encode_frame(fin, opcode, &[i as u8; 4], mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, &[i as u8; 4]);
		}
	}

	#[test]
	fn wire_200_wave246_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2460_0246;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--bcher-kva.example/%E0%A4%A?a=1&b=%ZZ",
			"Set-Cookie: s=1%202; Domain=.example.com; Path=/; HttpOnly",
			"Content-Type: text/html; charset=utf-8\r\nX-Foo: \u{00e9}\u{4e2d}\u{1f680}",
			"<div data-x=\"a\\\"b\">caf\u{00e9}</div>",
			".a\\:b { background: url('x%20y.png'); }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave252_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2520_0252;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--mnchen-3ya.example/%F0%9F%9A%80?k=%GG&v=1",
			"Set-Cookie: sid=abc%2Bdef; SameSite=Lax; Secure; Path=/",
			"Cache-Control: no-store\r\nX-Note: \u{00e9}\u{65e5}\u{1f525}",
			"<span title=\"x\\\"y\">na\u{00ef}ve</span>",
			".c\\:d { content: 'z%20w'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave258_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2580_0258;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--strae-oqa.example/%C3%A9?a=%ZZ&b=2",
			"Set-Cookie: tok=xyz%3D; HttpOnly; SameSite=Strict; Path=/",
			"Vary: Accept-Encoding\r\nX-Tag: \u{00e9}\u{4e2d}\u{1f31f}",
			"<a href=\"/x\" title=\"q\\\"r\">caf\u{00e9}</a>",
			".e\\:f { content: 'u%20v'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave264_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2640_0264;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--zrich-kva.example/%C3%B6?x=%QQ&y=3",
			"Set-Cookie: sess=123%2F4; Secure; SameSite=None; Path=/",
			"ETag: \"w64\"\r\nX-Lbl: \u{00e9}\u{65e5}\u{1f600}",
			"<div data-k=\"a\\\"b\">caf\u{00e9}</div>",
			".g\\:h { content: 'p%20q'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave270_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2700_0270;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--kln-sna.example/%C3%BC?z=%VV&w=4",
			"Set-Cookie: sid=789%2F0; HttpOnly; SameSite=Lax; Path=/",
			"ETag: \"w70\"\r\nX-Lbl: \u{00e9}\u{65e5}\u{1f680}",
			"<div data-m=\"a\\\"b\">na\u{00ef}ve</div>",
			".i\\:j { content: 'r%20s'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave276_url_cookie_header_utf8_trunc_wire_fuzz() {
		let mut state: u32 = 0x2760_0276;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"https://xn--mnchen-3ya.example/%C3%B6?k=%WW&v=5",
			"Set-Cookie: tok=456%2F1; Secure; HttpOnly; SameSite=Strict; Path=/",
			"ETag: \"w76\"\r\nX-Lbl: \u{00e9}\u{65e5}\u{1f525}",
			"<div data-n=\"a\\\"b\">r\u{00e9}sum\u{00e9}</div>",
			".k\\:l { content: 't%20u'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("u".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let ws = ws_encode_frame(true, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave282_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x2820_0282;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Malformed: v1\r\nSet-Cookie: a=1; Path=/; SameSite=None",
			"https://xn--strae-oqa.example/%C3%9F?q=%ZZ&r=9",
			"Cookie: sid=abc%2Fdef; raw=\u{00e9}\u{65e5}\u{1f389}",
			"<a href=\"x\\\"y\">caf\u{00e9}</a>",
			".m\\:n { content: 'u%20v'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave288_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x2880_0288;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Bad: v2\r\nSet-Cookie: b=2; Path=/; HttpOnly",
			"https://xn--bcher-kva.example/%C3%BC?p=%YY&s=7",
			"Cookie: jwt=xyz%2E123; raw=\u{00e9}\u{65e5}\u{1f680}",
			"<div data-p=\"q\\\"r\">na\u{00ef}ve</div>",
			".n\\:o { content: 'v%20w'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave294_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x2940_0294;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Trace: v3\r\nSet-Cookie: c=3; Path=/; Secure",
			"https://xn--gro-mka.example/%C3%9F?t=%XX&u=8",
			"Cookie: csrf=mno%2B456; raw=\u{00e9}\u{65e5}\u{1f525}",
			"<span data-s=\"t\\\"u\">r\u{00e9}sum\u{00e9}</span>",
			".o\\:p { content: 'w%20x'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave300_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x3000_0300;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 300\r\nSet-Cookie: m=300; Path=/; Secure; SameSite=Lax",
			"https://xn--mnchen-3ya.example/%C3%B6?w=%QQ&z=300",
			"Cookie: s=300%2Fok; raw=\u{00e9}\u{65e5}\u{1f389}",
			"<div data-w=\"3\\\"0\">caf\u{00e9}</div>",
			".p\\:q { content: 'x%20y'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave306_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x3060_0306;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 306\r\nSet-Cookie: m=306; Path=/; HttpOnly; SameSite=Strict",
			"https://xn--kln-sna.example/%C3%BC?w=%VV&z=306",
			"Cookie: s=306%2Fok; raw=\u{00e9}\u{65e5}\u{1f680}",
			"<div data-w=\"3\\\"6\">na\u{00ef}ve</div>",
			".q\\:r { content: 'y%20z'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave312_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x3120_0312;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 312\r\nSet-Cookie: m=312; Path=/; Secure; SameSite=None",
			"https://xn--zrich-kva.example/%C3%B6?w=%WW&z=312",
			"Cookie: s=312%2Fok; raw=\u{00e9}\u{65e5}\u{1f525}",
			"<div data-w=\"3\\\"2\">r\u{00e9}sum\u{00e9}</div>",
			".r\\:s { content: 'z%20a'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave318_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x3180_0318;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 318\r\nSet-Cookie: m=318; Path=/; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.example/%C3%9F?w=%XX&z=318",
			"Cookie: s=318%2Fok; raw=\u{00e9}\u{65e5}\u{1f389}",
			"<div data-w=\"3\\\"8\">caf\u{00e9}</div>",
			".s\\:t { content: 'a%20b'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave324_header_cookie_varuint_lz4_ws_utf8_trunc_fuzz() {
		let mut state: u32 = 0x3240_0324;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 324\r\nSet-Cookie: m=324; Path=/; Secure; SameSite=Strict",
			"https://xn--bcher-kva.example/%C3%BC?w=%YY&z=324",
			"Cookie: s=324%2Fok; raw=\u{00e9}\u{65e5}\u{1f680}",
			"<div data-w=\"3\\\"4\">na\u{00ef}ve</div>",
			".t\\:u { content: 'b%20c'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave330_header_cookie_punycode_lz4_ws_trunc_fuzz() {
		let mut state: u32 = 0x3300_0330;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave: 330\r\nSet-Cookie: m=330; Path=/; HttpOnly; SameSite=Lax",
			"https://xn--mnchen-3ya.example/%C3%B6?w=%ZZ&z=330",
			"Cookie: s=330%2Fok; raw=\u{00e9}\u{65e5}\u{1f525}",
			"<div data-w=\"3\\\"0\">r\u{00e9}sum\u{00e9}</div>",
			".u\\:v { content: 'c%20d'; }",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let ws = ws_encode_frame(fin, 1, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave336_headers_cookies_punycode_lz4_ws_fuzz() {
		let mut state: u32 = 0x3360_0336;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"Bad Header\0: val\r\nSet-Cookie: a=1; Domain=.example; SameSite=None; Secure",
			"https://xn--bcher-kva.example/%E0%A4%A?k=%ZZ&m=%2F%3D",
			"Cookie: c=336; empty=; quoted=\"x;y=z\"; utf8=\u{00fc}\u{2603}\u{1f680}",
			"Transfer-Encoding: chunked\r\nContent-Length: 999999999999",
			"ws-edge-payload-\u{00e0}\u{00e8}\u{00ec}\u{00f2}\u{00f9}-0123456789",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave342_headers_cookies_punycode_lz4_ws_fuzz() {
		let mut state: u32 = 0x3420_0342;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-342: a\tb\r\nSet-Cookie: w=342; Max-Age=-1; Path=/a%20b; HttpOnly",
			"https://xn--fsqu00a.xn--0zwm56d/%C0%AF?u=%00&v=%ZZ",
			"Cookie: =noname; a=\"b\\;c\"; k=342",
			"Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			"lz4-repeat-342-342-342-342-342-342-342-342-\u{00df}\u{2713}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave348_headers_cookies_punycode_lz4_ws_fuzz() {
		let mut state: u32 = 0x3480_0348;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-348: v\r\nSet-Cookie: c=348; Expires=Wed, 21 Oct 2015 07:28:00 GMT; SameSite=Strict",
			"https://xn--eckwd4c7c.example/%F0%9F%94%A5?a=%25&b=%GG",
			"Cookie: k1=v1; k2=\"a; b\"; flagonly",
			"Content-Encoding: br, gzip\r\nVary: Accept-Encoding, Origin",
			"lz4-block-348-348-348-348-348-348-\u{00e7}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave354_headers_cookies_punycode_lz4_ws_fuzz() {
		let mut state: u32 = 0x3540_0354;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-354: z\r\nSet-Cookie: sid=354; Path=/; HttpOnly; Partitioned",
			"https://xn--strae-oqa.example/%E2%9C%93?q=%ZZ&r=%2F%3F",
			"Cookie: a=1; b=\"x;y\"; ; trailing=",
			"Cache-Control: public, max-age=3600, stale-while-revalidate=60",
			"lz4-edge-354-354-354-354-354-354-\u{00f1}\u{2602}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave360_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3600_0360;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-360: ok\r\nSet-Cookie: tok=360; Path=/; Secure; SameSite=Lax",
			"https://xn--zckzah.example/%E3%81%82?p=%ZZ&r=%20%2F",
			"Cookie: c=360; d=\"a=b;c\"; bareflag",
			"Content-Type: text/html; charset=utf-8\r\nX-Frame-Options: DENY",
			"lz4-varuint-360-360-360-360-360-360-\u{00ea}\u{2600}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave366_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3660_0366;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-366: ok\r\nSet-Cookie: sess=366; Path=/; HttpOnly; SameSite=None; Secure",
			"https://xn--fsq.example/%E2%82%AC?k=%ZZ&m=%3D%26",
			"Cookie: x=1; y=\"p;q=r\"; onlyflag; empty=",
			"Strict-Transport-Security: max-age=31536000; includeSubDomains",
			"lz4-varuint-366-366-366-366-366-366-\u{00f6}\u{2606}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave372_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3720_0372;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-372: ok\r\nSet-Cookie: id=372; Path=/api; HttpOnly; SameSite=Lax",
			"https://xn--mnchen-3ya.de/%C3%BC?k=%ZZ&v=%2B%2F",
			"Cookie: k=372; q=\"a;b=c\"; flag; empty=",
			"Permissions-Policy: camera=(), microphone=(), geolocation=()",
			"lz4-varuint-372-372-372-372-372-372-\u{00e9}\u{2601}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave378_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3780_0378;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-378: ok\r\nSet-Cookie: tk=378; Path=/v2; HttpOnly; SameSite=Strict",
			"https://xn--bcher-kva.ch/%C3%B6?a=%ZZ&b=%21%22",
			"Cookie: m=378; s=\"x;y=z\"; solo; blank=",
			"Referrer-Policy: strict-origin-when-cross-origin",
			"lz4-varuint-378-378-378-378-378-378-\u{00ea}\u{2603}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave384_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3840_0384;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-384: ok\r\nSet-Cookie: tk=384; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=384; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-384-384-384-384-384-384-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave390_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3900_0390;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-390: ok\r\nSet-Cookie: tk=390; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=390; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-390-390-390-390-390-390-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave396_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x3960_0396;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-396: ok\r\nSet-Cookie: tk=396; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=396; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-396-396-396-396-396-396-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave402_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x4020_0402;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-402: ok\r\nSet-Cookie: tk=402; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=402; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-402-402-402-402-402-402-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave408_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x4080_0408;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-408: ok\r\nSet-Cookie: tk=408; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=408; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-408-408-408-408-408-408-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave414_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x4140_0414;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-414: ok\r\nSet-Cookie: tk=414; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=414; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-414-414-414-414-414-414-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave420_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x4200_0420;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-420: ok\r\nSet-Cookie: tk=420; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=420; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-420-420-420-420-420-420-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave426_headers_cookies_punycode_lz4_varuint_ws_fuzz() {
		let mut state: u32 = 0x4260_0426;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"X-Wave-426: ok\r\nSet-Cookie: tk=426; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?a=%ZZ&b=%23%24",
			"Cookie: p=426; q=\"a;b=c\"; flag; empty=",
			"Cross-Origin-Opener-Policy: same-origin",
			"lz4-varuint-426-426-426-426-426-426-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave432_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4320_0432;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w432\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-432: ok\r\nSet-Cookie: tk=432; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-432-432-432-432-432-432-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave438_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4380_0438;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w438\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-438: ok\r\nSet-Cookie: tk=438; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-438-438-438-438-438-438-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave444_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4440_0444;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w444\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-444: ok\r\nSet-Cookie: tk=444; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-444-444-444-444-444-444-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave450_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4500_0450;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w450\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-450: ok\r\nSet-Cookie: tk=450; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-450-450-450-450-450-450-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave456_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4560_0456;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w456\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-456: ok\r\nSet-Cookie: tk=456; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-456-456-456-456-456-456-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave462_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4620_0462;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w462\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-462: ok\r\nSet-Cookie: tk=462; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-462-462-462-462-462-462-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave468_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4680_0468;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w468\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-468: ok\r\nSet-Cookie: tk=468; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-468-468-468-468-468-468-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave474_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4740_0474;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w474\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-474: ok\r\nSet-Cookie: tk=474; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-474-474-474-474-474-474-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave480_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4800_0480;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w480\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-480: ok\r\nSet-Cookie: tk=480; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-480-480-480-480-480-480-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave486_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4860_0486;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w486\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-486: ok\r\nSet-Cookie: tk=486; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-486-486-486-486-486-486-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave492_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4920_0492;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w492\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-492: ok\r\nSet-Cookie: tk=492; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-492-492-492-492-492-492-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave498_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x4980_0498;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w498\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-498: ok\r\nSet-Cookie: tk=498; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-498-498-498-498-498-498-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave504_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5040_0504;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w504\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-504: ok\r\nSet-Cookie: tk=504; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-504-504-504-504-504-504-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave510_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5100_0510;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w510\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-510: ok\r\nSet-Cookie: tk=510; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-510-510-510-510-510-510-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave516_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5160_0516;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w516\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-516: ok\r\nSet-Cookie: tk=516; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-516-516-516-516-516-516-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave522_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5220_0522;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w522\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-522: ok\r\nSet-Cookie: tk=522; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-522-522-522-522-522-522-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave528_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5280_0528;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w528\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-528: ok\r\nSet-Cookie: tk=528; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-528-528-528-528-528-528-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave534_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5340_0534;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w534\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-534: ok\r\nSet-Cookie: tk=534; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-534-534-534-534-534-534-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave540_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5400_0540;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w540\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-540: ok\r\nSet-Cookie: tk=540; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-540-540-540-540-540-540-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave546_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5460_0546;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w546\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-546: ok\r\nSet-Cookie: tk=546; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-546-546-546-546-546-546-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave552_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5520_0552;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w552\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-552: ok\r\nSet-Cookie: tk=552; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-552-552-552-552-552-552-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave558_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5580_0558;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w558\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-558: ok\r\nSet-Cookie: tk=558; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-558-558-558-558-558-558-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave564_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5640_0564;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w564\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-564: ok\r\nSet-Cookie: tk=564; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-564-564-564-564-564-564-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave570_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5700_0570;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w570\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-570: ok\r\nSet-Cookie: tk=570; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-570-570-570-570-570-570-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave576_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5760_0576;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w576\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-576: ok\r\nSet-Cookie: tk=576; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-576-576-576-576-576-576-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave582_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5820_0582;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w582\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-582: ok\r\nSet-Cookie: tk=582; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-582-582-582-582-582-582-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave588_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5880_0588;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w588\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-588: ok\r\nSet-Cookie: tk=588; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-588-588-588-588-588-588-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave594_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x5940_0594;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w594\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-594: ok\r\nSet-Cookie: tk=594; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-594-594-594-594-594-594-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave600_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6000_0600;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w600\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-600: ok\r\nSet-Cookie: tk=600; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-600-600-600-600-600-600-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave606_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6060_0606;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w606\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-606: ok\r\nSet-Cookie: tk=606; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-606-606-606-606-606-606-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave612_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6120_0612;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w612\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-612: ok\r\nSet-Cookie: tk=612; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-612-612-612-612-612-612-\u{00fc}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave618_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6180_0618;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w618\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-618: ok\r\nSet-Cookie: tk=618; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-618-618-618-618-618-618-\u{00e9}\u{2606}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave624_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6240_0624;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w624\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-624: ok\r\nSet-Cookie: tk=624; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-624-624-624-624-624-624-\u{00ea}\u{2607}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave630_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6300_0630;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w630\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-630: ok\r\nSet-Cookie: tk=630; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-630-630-630-630-630-630-\u{00eb}\u{2608}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave636_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6360_0636;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w636\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-636: ok\r\nSet-Cookie: tk=636; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-636-636-636-636-636-636-\u{00ec}\u{2609}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave642_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6420_0642;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w642\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-642: ok\r\nSet-Cookie: tk=642; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-642-642-642-642-642-642-\u{00ed}\u{260a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave648_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6480_0648;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w648\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-648: ok\r\nSet-Cookie: tk=648; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-648-648-648-648-648-648-\u{00ee}\u{260b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave654_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6540_0654;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w654\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-654: ok\r\nSet-Cookie: tk=654; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-654-654-654-654-654-654-\u{00ef}\u{260c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave660_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6600_0660;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w660\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-660: ok\r\nSet-Cookie: tk=660; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-660-660-660-660-660-660-\u{00ea}\u{260d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave666_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6660_0666;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w666\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-666: ok\r\nSet-Cookie: tk=666; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-666-666-666-666-666-666-\u{00eb}\u{260e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave672_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6720_0672;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w672\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-672: ok\r\nSet-Cookie: tk=672; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-672-672-672-672-672-672-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave678_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6780_0678;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w678\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-678: ok\r\nSet-Cookie: tk=678; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-678-678-678-678-678-678-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave684_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6840_0684;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w684\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-684: ok\r\nSet-Cookie: tk=684; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-684-684-684-684-684-684-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave690_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6900_0690;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w690\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-690: ok\r\nSet-Cookie: tk=690; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-690-690-690-690-690-690-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave696_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x6960_0696;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w696\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-696: ok\r\nSet-Cookie: tk=696; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-696-696-696-696-696-696-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave702_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7020_0702;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w702\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-702: ok\r\nSet-Cookie: tk=702; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-702-702-702-702-702-702-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave708_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7080_0708;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w708\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-708: ok\r\nSet-Cookie: tk=708; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-708-708-708-708-708-708-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave714_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7140_0714;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w714\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-714: ok\r\nSet-Cookie: tk=714; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-714-714-714-714-714-714-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave720_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7200_0720;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w720\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-720: ok\r\nSet-Cookie: tk=720; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-720-720-720-720-720-720-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave726_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7260_0726;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w726\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-726: ok\r\nSet-Cookie: tk=726; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-726-726-726-726-726-726-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave732_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7320_0732;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w732\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-732: ok\r\nSet-Cookie: tk=732; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-732-732-732-732-732-732-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave738_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7380_0738;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w738\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-738: ok\r\nSet-Cookie: tk=738; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-738-738-738-738-738-738-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave744_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7440_0744;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w744\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-744: ok\r\nSet-Cookie: tk=744; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-744-744-744-744-744-744-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave750_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7500_0750;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w750\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-750: ok\r\nSet-Cookie: tk=750; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-750-750-750-750-750-750-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave756_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7560_0756;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w756\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-756: ok\r\nSet-Cookie: tk=756; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-756-756-756-756-756-756-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave762_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7620_0762;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w762\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-762: ok\r\nSet-Cookie: tk=762; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-762-762-762-762-762-762-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave768_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7680_0768;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w768\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-768: ok\r\nSet-Cookie: tk=768; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-768-768-768-768-768-768-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave774_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7740_0774;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w774\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-774: ok\r\nSet-Cookie: tk=774; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-774-774-774-774-774-774-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave780_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7800_0780;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w780\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-780: ok\r\nSet-Cookie: tk=780; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-780-780-780-780-780-780-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave786_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7860_0786;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w786\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-786: ok\r\nSet-Cookie: tk=786; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-786-786-786-786-786-786-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave792_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7920_0792;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w792\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-792: ok\r\nSet-Cookie: tk=792; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-792-792-792-792-792-792-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave798_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x7980_0798;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w798\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-798: ok\r\nSet-Cookie: tk=798; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-798-798-798-798-798-798-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave804_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8040_0804;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w804\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-804: ok\r\nSet-Cookie: tk=804; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-804-804-804-804-804-804-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave810_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8100_0810;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w810\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-810: ok\r\nSet-Cookie: tk=810; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-810-810-810-810-810-810-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave816_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8160_0816;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w816\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-816: ok\r\nSet-Cookie: tk=816; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-816-816-816-816-816-816-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave822_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8220_0822;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w822\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-822: ok\r\nSet-Cookie: tk=822; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-822-822-822-822-822-822-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave828_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8280_0828;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w828\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-828: ok\r\nSet-Cookie: tk=828; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-828-828-828-828-828-828-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave834_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8340_0834;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w834\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-834: ok\r\nSet-Cookie: tk=834; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-834-834-834-834-834-834-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave840_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8400_0840;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w840\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-840: ok\r\nSet-Cookie: tk=840; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-840-840-840-840-840-840-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave846_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8460_0846;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w846\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-846: ok\r\nSet-Cookie: tk=846; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-846-846-846-846-846-846-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave852_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8520_0852;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w852\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-852: ok\r\nSet-Cookie: tk=852; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-852-852-852-852-852-852-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave858_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8580_0858;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w858\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-858: ok\r\nSet-Cookie: tk=858; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-858-858-858-858-858-858-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave864_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8640_0864;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w864\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-864: ok\r\nSet-Cookie: tk=864; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-864-864-864-864-864-864-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave870_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8700_0870;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w870\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-870: ok\r\nSet-Cookie: tk=870; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-870-870-870-870-870-870-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave876_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8760_0876;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w876\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-876: ok\r\nSet-Cookie: tk=876; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-876-876-876-876-876-876-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave882_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8820_0882;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w882\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-882: ok\r\nSet-Cookie: tk=882; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-882-882-882-882-882-882-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave888_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8880_0888;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w888\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-888: ok\r\nSet-Cookie: tk=888; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-888-888-888-888-888-888-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave894_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x8940_0894;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w894\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-894: ok\r\nSet-Cookie: tk=894; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-894-894-894-894-894-894-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave900_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9000_0900;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w900\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-900: ok\r\nSet-Cookie: tk=900; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-900-900-900-900-900-900-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave906_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9060_0906;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w906\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-906: ok\r\nSet-Cookie: tk=906; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-906-906-906-906-906-906-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave912_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9120_0912;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w912\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-912: ok\r\nSet-Cookie: tk=912; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-912-912-912-912-912-912-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave918_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9180_0918;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w918\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-918: ok\r\nSet-Cookie: tk=918; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-918-918-918-918-918-918-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave924_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9240_0924;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w924\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-924: ok\r\nSet-Cookie: tk=924; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-924-924-924-924-924-924-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave930_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9300_0930;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w930\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-930: ok\r\nSet-Cookie: tk=930; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-930-930-930-930-930-930-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave936_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9360_0936;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w936\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-936: ok\r\nSet-Cookie: tk=936; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-936-936-936-936-936-936-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave942_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9420_0942;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w942\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-942: ok\r\nSet-Cookie: tk=942; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-942-942-942-942-942-942-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave948_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9480_0948;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w948\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-948: ok\r\nSet-Cookie: tk=948; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-948-948-948-948-948-948-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave954_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9540_0954;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w954\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-954: ok\r\nSet-Cookie: tk=954; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-954-954-954-954-954-954-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave960_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9600_0960;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w960\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-960: ok\r\nSet-Cookie: tk=960; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-960-960-960-960-960-960-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave966_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9660_0966;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w966\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-966: ok\r\nSet-Cookie: tk=966; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-966-966-966-966-966-966-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave971_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9710_0971;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w971\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-971: ok\r\nSet-Cookie: tk=971; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-971-971-971-971-971-971-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave977_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9770_0977;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w977\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-977: ok\r\nSet-Cookie: tk=977; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-977-977-977-977-977-977-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave983_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9830_0983;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w983\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-983: ok\r\nSet-Cookie: tk=983; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-983-983-983-983-983-983-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave989_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9890_0989;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w989\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-989: ok\r\nSet-Cookie: tk=989; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-989-989-989-989-989-989-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave995_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x9950_0995;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w995\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-995: ok\r\nSet-Cookie: tk=995; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-995-995-995-995-995-995-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1001_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1001_1001;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1001\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1001: ok\r\nSet-Cookie: tk=1001; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1001-1001-1001-1001-1001-1001-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1007_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1007_1007;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1007\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1007: ok\r\nSet-Cookie: tk=1007; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1007-1007-1007-1007-1007-1007-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1013_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1013_1013;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1013\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1013: ok\r\nSet-Cookie: tk=1013; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1013-1013-1013-1013-1013-1013-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1019_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1019_1019;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1019\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1019: ok\r\nSet-Cookie: tk=1019; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1019-1019-1019-1019-1019-1019-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1025_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1025_1025;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1025\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1025: ok\r\nSet-Cookie: tk=1025; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1025-1025-1025-1025-1025-1025-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1031_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1031_1031;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1031\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1031: ok\r\nSet-Cookie: tk=1031; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1031-1031-1031-1031-1031-1031-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1037_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1037_1037;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1037\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1037: ok\r\nSet-Cookie: tk=1037; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1037-1037-1037-1037-1037-1037-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1043_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1043_1043;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1043\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1043: ok\r\nSet-Cookie: tk=1043; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1043-1043-1043-1043-1043-1043-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1049_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1049_1049;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1049\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1049: ok\r\nSet-Cookie: tk=1049; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1049-1049-1049-1049-1049-1049-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1055_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1055_1055;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1055\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1055: ok\r\nSet-Cookie: tk=1055; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1055-1055-1055-1055-1055-1055-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1065_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1065_1065;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1065\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1065: ok\r\nSet-Cookie: tk=1065; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1065-1065-1065-1065-1065-1065-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1071_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1071_1071;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1071\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1071: ok\r\nSet-Cookie: tk=1071; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1071-1071-1071-1071-1071-1071-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1077_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1077_1077;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1077\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1077: ok\r\nSet-Cookie: tk=1077; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1077-1077-1077-1077-1077-1077-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1083_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1083_1083;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1083\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1083: ok\r\nSet-Cookie: tk=1083; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1083-1083-1083-1083-1083-1083-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1089_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1089_1089;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1089\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1089: ok\r\nSet-Cookie: tk=1089; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1089-1089-1089-1089-1089-1089-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1095_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1095_1095;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1095\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1095: ok\r\nSet-Cookie: tk=1095; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1095-1095-1095-1095-1095-1095-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1101_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1101_1101;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1101\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1101: ok\r\nSet-Cookie: tk=1101; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1101-1101-1101-1101-1101-1101-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1107_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1107_1107;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1107\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1107: ok\r\nSet-Cookie: tk=1107; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1107-1107-1107-1107-1107-1107-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1113_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1113_1113;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1113\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1113: ok\r\nSet-Cookie: tk=1113; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1113-1113-1113-1113-1113-1113-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1119_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1119_1119;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1119\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1119: ok\r\nSet-Cookie: tk=1119; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1119-1119-1119-1119-1119-1119-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1125_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1125_1125;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1125\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1125: ok\r\nSet-Cookie: tk=1125; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1125-1125-1125-1125-1125-1125-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1131_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1131_1131;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1131\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1131: ok\r\nSet-Cookie: tk=1131; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1131-1131-1131-1131-1131-1131-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1137_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1137_1137;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1137\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1137: ok\r\nSet-Cookie: tk=1137; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1137-1137-1137-1137-1137-1137-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1143_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1143_1143;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1143\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1143: ok\r\nSet-Cookie: tk=1143; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1143-1143-1143-1143-1143-1143-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1151_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1151_1151;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1151\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1151: ok\r\nSet-Cookie: tk=1151; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1151-1151-1151-1151-1151-1151-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1156_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1156_1156;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1156\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1156: ok\r\nSet-Cookie: tk=1156; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1156-1156-1156-1156-1156-1156-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1164_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1164_1164;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1164\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1164: ok\r\nSet-Cookie: tk=1164; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1164-1164-1164-1164-1164-1164-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1170_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1170_1170;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1170\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1170: ok\r\nSet-Cookie: tk=1170; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1170-1170-1170-1170-1170-1170-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1176_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1176_1176;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1176\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1176: ok\r\nSet-Cookie: tk=1176; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1176-1176-1176-1176-1176-1176-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1182_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1182_1182;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1182\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1182: ok\r\nSet-Cookie: tk=1182; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1182-1182-1182-1182-1182-1182-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1188_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1188_1188;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1188\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1188: ok\r\nSet-Cookie: tk=1188; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1188-1188-1188-1188-1188-1188-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1195_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1195_1195;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1195\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1195: ok\r\nSet-Cookie: tk=1195; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1195-1195-1195-1195-1195-1195-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1201_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1201_1201;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1201\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1201: ok\r\nSet-Cookie: tk=1201; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1201-1201-1201-1201-1201-1201-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1207_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1207_1207;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1207\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1207: ok\r\nSet-Cookie: tk=1207; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1207-1207-1207-1207-1207-1207-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1213_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1213_1213;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1213\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1213: ok\r\nSet-Cookie: tk=1213; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1213-1213-1213-1213-1213-1213-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1219_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1219_1219;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1219\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1219: ok\r\nSet-Cookie: tk=1219; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1219-1219-1219-1219-1219-1219-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1225_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1225_1225;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1225\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1225: ok\r\nSet-Cookie: tk=1225; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1225-1225-1225-1225-1225-1225-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1231_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1231_1231;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1231\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1231: ok\r\nSet-Cookie: tk=1231; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1231-1231-1231-1231-1231-1231-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1237_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1237_1237;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1237\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1237: ok\r\nSet-Cookie: tk=1237; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1237-1237-1237-1237-1237-1237-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1243_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1243_1243;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1243\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1243: ok\r\nSet-Cookie: tk=1243; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1243-1243-1243-1243-1243-1243-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1293_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1293_1293;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1293\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1293: ok\r\nSet-Cookie: tk=1293; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1293-1293-1293-1293-1293-1293-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1299_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1299_1299;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1299\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1299: ok\r\nSet-Cookie: tk=1299; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1299-1299-1299-1299-1299-1299-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1305_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1305_1305;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1305\",\"paths\":[\"../a\",\"/b//c\",\"\\0\"]}",
			"/ext/../../etc/passwd?a=%ZZ&b=%2f%2e%2e",
			"X-Wave-1305: ok\r\nSet-Cookie: tk=1305; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.de/%C3%9F?json=%7B%22__proto__%22%3A1%7D",
			"lz4-manifest-1305-1305-1305-1305-1305-1305-\u{00ec}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1311_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1311_1311;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1311\",\"paths\":[\"../x\",\"/y//z\",\"\\0\"]}",
			"/ext/../../var/log?k=%GG&m=%2e%2e%2f",
			"X-Wave-1311: ok\r\nSet-Cookie: tk=1311; Path=/v3; Secure; SameSite=Strict",
			"https://xn--bcher-kva.example/%C3%BC?json=%7B%22constructor%22%3A1%7D",
			"lz4-manifest-1311-1311-1311-1311-1311-1311-\u{00f4}\u{2615}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1317_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1317_1317;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1317\",\"paths\":[\"../m\",\"/n//o\",\"\\0\"]}",
			"/ext/../../tmp/cache?p=%HH&q=%2e%2e%2f",
			"X-Wave-1317: ok\r\nSet-Cookie: tk=1317; Path=/v3; HttpOnly; Secure",
			"https://xn--mnchen-3ya.example/%C3%B6?json=%7B%22prototype%22%3A1%7D",
			"lz4-manifest-1317-1317-1317-1317-1317-1317-\u{00e4}\u{260c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1323_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1323_1323;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1323\",\"paths\":[\"../p\",\"/q//r\",\"\\0\"]}",
			"/ext/../../opt/data?u=%JJ&v=%2f%2e%2e",
			"X-Wave-1323: ok\r\nSet-Cookie: tk=1323; Path=/v3; SameSite=None; Secure",
			"https://xn--kln-sna.example/%C3%B6?json=%7B%22toString%22%3A1%7D",
			"lz4-manifest-1323-1323-1323-1323-1323-1323-\u{00eb}\u{2610}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1329_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1329_1329;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1329\",\"paths\":[\"../s\",\"/t//u\",\"\\0\"]}",
			"/ext/../../srv/data?w=%KK&x=%2e%2e%2f",
			"X-Wave-1329: ok\r\nSet-Cookie: tk=1329; Path=/v3; HttpOnly; SameSite=Strict",
			"https://xn--zrich-kva.example/%C3%BC?json=%7B%22valueOf%22%3A1%7D",
			"lz4-manifest-1329-1329-1329-1329-1329-1329-\u{00ef}\u{2612}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1335_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1335_1335;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1335\",\"paths\":[\"../v\",\"/w//x\",\"\\0\"]}",
			"/ext/../../run/sock?y=%LL&z=%2f%2e%2e",
			"X-Wave-1335: ok\r\nSet-Cookie: tk=1335; Path=/v3; Secure; HttpOnly",
			"https://xn--frst-kva.example/%C3%BC?json=%7B%22__defineGetter__%22%3A1%7D",
			"lz4-manifest-1335-1335-1335-1335-1335-1335-\u{00f9}\u{2613}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1341_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1341_1341;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1341\",\"paths\":[\"../a1\",\"/b1//c1\",\"\\0\"]}",
			"/ext/../../lib/mod?a=%MM&b=%2e%2e%2f",
			"X-Wave-1341: ok\r\nSet-Cookie: tk=1341; Path=/v3; SameSite=Lax; HttpOnly",
			"https://xn--mnchen-3ya.de/%C3%BC?json=%7B%22__proto__%22%3A2%7D",
			"lz4-manifest-1341-1341-1341-1341-1341-1341-\u{00ea}\u{2614}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1347_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1347_1347;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1347\",\"paths\":[\"../d1\",\"/e1//f1\",\"\\0\"]}",
			"/ext/../../usr/share?c=%NN&d=%2f%2e%2e",
			"X-Wave-1347: ok\r\nSet-Cookie: tk=1347; Path=/v3; SameSite=Strict; Secure",
			"https://xn--bcher-kva.de/%C3%B6?json=%7B%22constructor%22%3A2%7D",
			"lz4-manifest-1347-1347-1347-1347-1347-1347-\u{00eb}\u{2615}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1353_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1353_1353;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1353\",\"paths\":[\"../g1\",\"/h1//i1\",\"\\0\"]}",
			"/ext/../../proc/self?e=%OO&f=%2e%2e%2f",
			"X-Wave-1353: ok\r\nSet-Cookie: tk=1353; Path=/v3; HttpOnly; SameSite=Lax",
			"https://xn--strae-oqa.example/%C3%9F?json=%7B%22prototype%22%3A2%7D",
			"lz4-manifest-1353-1353-1353-1353-1353-1353-\u{00ec}\u{2616}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1359_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1359_1359;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1359\",\"paths\":[\"../j1\",\"/k1//l1\",\"\\0\"]}",
			"/ext/../../sys/fs?g=%PP&h=%2f%2e%2e",
			"X-Wave-1359: ok\r\nSet-Cookie: tk=1359; Path=/v3; Secure; SameSite=Strict",
			"https://xn--kln-sna.de/%C3%B6?json=%7B%22__proto__%22%3A3%7D",
			"lz4-manifest-1359-1359-1359-1359-1359-1359-\u{00f6}\u{2617}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1365_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1365_1365;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1365\",\"paths\":[\"../m1\",\"/n1//o1\",\"\\0\"]}",
			"/ext/../../var/tmp?i=%QQ&j=%2e%2e%2f",
			"X-Wave-1365: ok\r\nSet-Cookie: tk=1365; Path=/v3; HttpOnly; Secure",
			"https://xn--zrich-kva.de/%C3%BC?json=%7B%22toString%22%3A2%7D",
			"lz4-manifest-1365-1365-1365-1365-1365-1365-\u{00eb}\u{2618}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1371_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1371_1371;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1371\",\"paths\":[\"../p1\",\"/q1//r1\",\"\\0\"]}",
			"/ext/../../dev/null?k=%RR&l=%2f%2e%2e",
			"X-Wave-1371: ok\r\nSet-Cookie: tk=1371; Path=/v3; SameSite=Lax; Secure",
			"https://xn--mnchen-3ya.example/%C3%BC?json=%7B%22valueOf%22%3A2%7D",
			"lz4-manifest-1371-1371-1371-1371-1371-1371-\u{00fc}\u{2619}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1377_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1377_1377;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1377\",\"paths\":[\"../s1\",\"/t1//u1\",\"\\0\"]}",
			"/ext/../../opt/bin?m=%SS&n=%2e%2e%2f",
			"X-Wave-1377: ok\r\nSet-Cookie: tk=1377; Path=/v3; HttpOnly; SameSite=Strict",
			"https://xn--bcher-kva.example/%C3%BC?json=%7B%22__proto__%22%3A4%7D",
			"lz4-manifest-1377-1377-1377-1377-1377-1377-\u{00f9}\u{261a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1383_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1383_1383;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1383\",\"paths\":[\"../v1\",\"/w1//x1\",\"\\0\"]}",
			"/ext/../../srv/www?o=%TT&p=%2f%2e%2e",
			"X-Wave-1383: ok\r\nSet-Cookie: tk=1383; Path=/v3; Secure; HttpOnly",
			"https://xn--strae-oqa.example/%C3%9F?json=%7B%22constructor%22%3A3%7D",
			"lz4-manifest-1383-1383-1383-1383-1383-1383-\u{00fa}\u{261b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1389_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1389_1389;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1389\",\"paths\":[\"../y1\",\"/z1//a2\",\"\\0\"]}",
			"/ext/../../etc/hosts?q=%UU&r=%2e%2e%2f",
			"X-Wave-1389: ok\r\nSet-Cookie: tk=1389; Path=/v3; SameSite=None; HttpOnly",
			"https://xn--kln-sna.example/%C3%B6?json=%7B%22prototype%22%3A3%7D",
			"lz4-manifest-1389-1389-1389-1389-1389-1389-\u{00eb}\u{261c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1395_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1395_1395;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1395\",\"paths\":[\"../z1\",\"/a2//b3\",\"\\0\"]}",
			"/ext/../../etc/passwd?q=%VV&r=%2e%2e%2f",
			"X-Wave-1395: ok\r\nSet-Cookie: tk=1395; Path=/v4; SameSite=Lax; Secure",
			"https://xn--mnchen-3ya.example/%C3%BC?json=%7B%22__proto__%22%3A4%7D",
			"lz4-manifest-1395-1395-1395-1395-1395-1395-\u{00ef}\u{261e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1401_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1401_1401;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1401\",\"paths\":[\"../a1\",\"/b2//c3\",\"\\0\"]}",
			"/ext/../../etc/shadow?q=%WW&r=%2e%2e%2f",
			"X-Wave-1401: ok\r\nSet-Cookie: tk=1401; Path=/v5; SameSite=Strict; HttpOnly",
			"https://xn--nren-5qa.example/%C3%B8?json=%7B%22constructor%22%3A5%7D",
			"lz4-manifest-1401-1401-1401-1401-1401-1401-\u{00f1}\u{261f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1407_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1407_1407;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1407\",\"paths\":[\"../b1\",\"/c2//d3\",\"\\0\"]}",
			"/ext/../../etc/group?q=%XX&r=%2e%2e%2f",
			"X-Wave-1407: ok\r\nSet-Cookie: tk=1407; Path=/v6; SameSite=None; Secure",
			"https://xn--bcher-kva.example/%C3%B9?json=%7B%22toString%22%3A6%7D",
			"lz4-manifest-1407-1407-1407-1407-1407-1407-\u{00f2}\u{2620}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1413_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1413_1413;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1413\",\"paths\":[\"../c1\",\"/d2//e3\",\"\\0\"]}",
			"/ext/../../etc/resolv.conf?q=%YY&r=%2e%2e%2f",
			"X-Wave-1413: ok\r\nSet-Cookie: tk=1413; Path=/v7; SameSite=Lax; HttpOnly",
			"https://xn--strae-oqa.example/%C3%BA?json=%7B%22valueOf%22%3A7%7D",
			"lz4-manifest-1413-1413-1413-1413-1413-1413-\u{00f3}\u{2621}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1419_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1419_1419;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1419\",\"paths\":[\"../d1\",\"/e2//f3\",\"\\0\"]}",
			"/ext/../../etc/hostname?q=%ZZ&r=%2e%2e%2f",
			"X-Wave-1419: ok\r\nSet-Cookie: tk=1419; Path=/v8; SameSite=Strict; Secure",
			"https://xn--wrm-zna.example/%C3%BB?json=%7B%22hasOwnProperty%22%3A8%7D",
			"lz4-manifest-1419-1419-1419-1419-1419-1419-\u{00f4}\u{2622}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1425_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1425_1425;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1425\",\"paths\":[\"../e1\",\"/f2//g3\",\"\\0\"]}",
			"/ext/../../etc/machine-id?q=%AA&r=%2e%2e%2f",
			"X-Wave-1425: ok\r\nSet-Cookie: tk=1425; Path=/v9; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BC?json=%7B%22isPrototypeOf%22%3A9%7D",
			"lz4-manifest-1425-1425-1425-1425-1425-1425-\u{00f5}\u{2623}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1431_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1431_1431;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1431\",\"paths\":[\"../f1\",\"/g2//h3\",\"\\0\"]}",
			"/ext/../../etc/os-release?q=%BB&r=%2e%2e%2f",
			"X-Wave-1431: ok\r\nSet-Cookie: tk=1431; Path=/v10; SameSite=Lax; Secure",
			"https://xn--mnchen-3ya.example/%C3%B6?json=%7B%22__defineGetter__%22%3A10%7D",
			"lz4-manifest-1431-1431-1431-1431-1431-1431-\u{00f6}\u{2624}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1436_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1436_1436;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1436\",\"paths\":[\"../g1\",\"/h2//i3\",\"\\0\"]}",
			"/ext/../../etc/nsswitch.conf?q=%CC&r=%2e%2e%2f",
			"X-Wave-1436: ok\r\nSet-Cookie: tk=1436; Path=/v11; SameSite=None; HttpOnly",
			"https://xn--nren-5qa.example/%C3%B9?json=%7B%22__lookupGetter__%22%3A11%7D",
			"lz4-manifest-1436-1436-1436-1436-1436-1436-\u{00f7}\u{2625}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1442_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1442_1442;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1442\",\"paths\":[\"../h1\",\"/i2//j3\",\"\\0\"]}",
			"/ext/../../etc/locale.gen?q=%DD&r=%2e%2e%2f",
			"X-Wave-1442: ok\r\nSet-Cookie: tk=1442; Path=/v12; SameSite=Strict; HttpOnly",
			"https://xn--kln-sna.example/%C3%BA?json=%7B%22__lookupSetter__%22%3A12%7D",
			"lz4-manifest-1442-1442-1442-1442-1442-1442-\u{00f8}\u{2626}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1448_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1448_1448;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1448\",\"paths\":[\"../i1\",\"/j2//k3\",\"\\0\"]}",
			"/ext/../../etc/protocols?q=%EE&r=%2e%2e%2f",
			"X-Wave-1448: ok\r\nSet-Cookie: tk=1448; Path=/v13; SameSite=Lax; HttpOnly",
			"https://xn--strae-oqa.example/%C3%BB?json=%7B%22__defineSetter__%22%3A13%7D",
			"lz4-manifest-1448-1448-1448-1448-1448-1448-\u{00f9}\u{2627}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1454_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1454_1454;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1454\",\"paths\":[\"../j1\",\"/k2//l3\",\"\\0\"]}",
			"/ext/../../etc/services?q=%FF&r=%2e%2e%2f",
			"X-Wave-1454: ok\r\nSet-Cookie: tk=1454; Path=/v14; SameSite=None; Secure",
			"https://xn--bcher-kva.example/%C3%BC?json=%7B%22__proto__%22%3A14%7D",
			"lz4-manifest-1454-1454-1454-1454-1454-1454-\u{00fa}\u{2628}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1460_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1460_1460;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1460\",\"paths\":[\"../k1\",\"/l2//m3\",\"\\0\"]}",
			"/ext/../../etc/fstab?q=%GG&r=%2e%2e%2f",
			"X-Wave-1460: ok\r\nSet-Cookie: tk=1460; Path=/v15; SameSite=Strict; HttpOnly",
			"https://xn--wrm-zna.example/%C3%B6?json=%7B%22constructor%22%3A15%7D",
			"lz4-manifest-1460-1460-1460-1460-1460-1460-\u{00fb}\u{2629}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1466_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1466_1466;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1466\",\"paths\":[\"../l1\",\"/m2//n3\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%HH&r=%2e%2e%2f",
			"X-Wave-1466: ok\r\nSet-Cookie: tk=1466; Path=/v16; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B7?json=%7B%22prototype%22%3A16%7D",
			"lz4-manifest-1466-1466-1466-1466-1466-1466-\u{00fc}\u{262a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1472_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1472_1472;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1472\",\"paths\":[\"../l2\",\"/m3//n4\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%II&r=%2e%2e%2f",
			"X-Wave-1472: ok\r\nSet-Cookie: tk=1472; Path=/v17; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B8?json=%7B%22prototype%22%3A17%7D",
			"lz4-manifest-1472-1472-1472-1472-1472-1472-\u{00fd}\u{262b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1478_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1478_1478;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1478\",\"paths\":[\"../l3\",\"/m4//n5\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%JJ&r=%2e%2e%2f",
			"X-Wave-1478: ok\r\nSet-Cookie: tk=1478; Path=/v18; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B9?json=%7B%22prototype%22%3A18%7D",
			"lz4-manifest-1478-1478-1478-1478-1478-1478-\u{00fe}\u{262c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1484_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1484_1484;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1484\",\"paths\":[\"../l4\",\"/m5//n6\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%KK&r=%2e%2e%2f",
			"X-Wave-1484: ok\r\nSet-Cookie: tk=1484; Path=/v19; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BA?json=%7B%22prototype%22%3A19%7D",
			"lz4-manifest-1484-1484-1484-1484-1484-1484-\u{00ff}\u{262d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1490_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1490_1490;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1490\",\"paths\":[\"../l5\",\"/m6//n7\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%LL&r=%2e%2e%2f",
			"X-Wave-1490: ok\r\nSet-Cookie: tk=1490; Path=/v20; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BB?json=%7B%22prototype%22%3A20%7D",
			"lz4-manifest-1490-1490-1490-1490-1490-1490-\u{00fc}\u{262e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1497_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1497_1497;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1497\",\"paths\":[\"../l6\",\"/m7//n8\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%MM&r=%2e%2e%2f",
			"X-Wave-1497: ok\r\nSet-Cookie: tk=1497; Path=/v21; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BC?json=%7B%22prototype%22%3A21%7D",
			"lz4-manifest-1497-1497-1497-1497-1497-1497-\u{00fd}\u{262f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1503_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1503_1503;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1503\",\"paths\":[\"../l7\",\"/m8//n9\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%NN&r=%2e%2e%2f",
			"X-Wave-1503: ok\r\nSet-Cookie: tk=1503; Path=/v22; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BD?json=%7B%22prototype%22%3A22%7D",
			"lz4-manifest-1503-1503-1503-1503-1503-1503-\u{00fe}\u{2630}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1509_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1509_1509;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1509\",\"paths\":[\"../l8\",\"/m9//n0\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%OO&r=%2e%2e%2f",
			"X-Wave-1509: ok\r\nSet-Cookie: tk=1509; Path=/v23; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BE?json=%7B%22prototype%22%3A23%7D",
			"lz4-manifest-1509-1509-1509-1509-1509-1509-\u{00ff}\u{2631}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1515_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1515_1515;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1515\",\"paths\":[\"../l9\",\"/m0//n1\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%PP&r=%2e%2e%2f",
			"X-Wave-1515: ok\r\nSet-Cookie: tk=1515; Path=/v24; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BF?json=%7B%22prototype%22%3A24%7D",
			"lz4-manifest-1515-1515-1515-1515-1515-1515-\u{00fc}\u{2632}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1521_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1521_1521;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1521\",\"paths\":[\"../l0\",\"/m1//n2\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%QQ&r=%2e%2e%2f",
			"X-Wave-1521: ok\r\nSet-Cookie: tk=1521; Path=/v25; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B6?json=%7B%22prototype%22%3A25%7D",
			"lz4-manifest-1521-1521-1521-1521-1521-1521-\u{00fd}\u{2633}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1527_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1527_1527;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1527\",\"paths\":[\"../l1\",\"/m2//n3\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%RR&r=%2e%2e%2f",
			"X-Wave-1527: ok\r\nSet-Cookie: tk=1527; Path=/v26; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B7?json=%7B%22prototype%22%3A26%7D",
			"lz4-manifest-1527-1527-1527-1527-1527-1527-\u{00fe}\u{2634}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1533_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1533_1533;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1533\",\"paths\":[\"../l2\",\"/m3//n4\",\"\\0\"]}",
			"/ext/../../etc/crontab?q=%SS&r=%2e%2e%2f",
			"X-Wave-1533: ok\r\nSet-Cookie: tk=1533; Path=/v27; SameSite=None; HttpOnly",
			"https://xn--frth-0ra.example/%C3%B8?json=%7B%22prototype%22%3A27%7D",
			"lz4-manifest-1533-1533-1533-1533-1533-1533-\u{00ff}\u{2635}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1539_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1539_1539;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1539\",\"paths\":[\"../m2\",\"/n3//o4\",\"\\0\"]}",
			"/ext/../../etc/hosts?q=%TT&r=%2e%2e%2f",
			"X-Wave-1539: ok\r\nSet-Cookie: tk=1539; Path=/v28; SameSite=Lax; HttpOnly",
			"https://xn--mnchen-3ya.example/%C3%B9?json=%7B%22prototype%22%3A28%7D",
			"lz4-manifest-1539-1539-1539-1539-1539-1539-\u{0100}\u{2636}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1545_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1545_1545;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1545\",\"paths\":[\"../n2\",\"/o3//p4\",\"\\0\"]}",
			"/ext/../../etc/group?q=%UU&r=%2e%2e%2f",
			"X-Wave-1545: ok\r\nSet-Cookie: tk=1545; Path=/v29; SameSite=Strict; HttpOnly",
			"https://xn--kln-sna.example/%C3%BA?json=%7B%22prototype%22%3A29%7D",
			"lz4-manifest-1545-1545-1545-1545-1545-1545-\u{0101}\u{2637}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1551_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1551_1551;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1551\",\"paths\":[\"../o2\",\"/p3//q4\",\"\\0\"]}",
			"/ext/../../etc/shadow?q=%VV&r=%2e%2e%2f",
			"X-Wave-1551: ok\r\nSet-Cookie: tk=1551; Path=/v30; SameSite=None; Secure",
			"https://xn--zrich-kva.example/%C3%BB?json=%7B%22prototype%22%3A30%7D",
			"lz4-manifest-1551-1551-1551-1551-1551-1551-\u{0102}\u{2638}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1557_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1557_1557;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1557\",\"paths\":[\"../p2\",\"/q3//r4\",\"\\0\"]}",
			"/ext/../../etc/passwd?q=%WW&r=%2e%2e%2f",
			"X-Wave-1557: ok\r\nSet-Cookie: tk=1557; Path=/v31; SameSite=Lax; Secure",
			"https://xn--bcher-kva.example/%C3%BC?json=%7B%22prototype%22%3A31%7D",
			"lz4-manifest-1557-1557-1557-1557-1557-1557-\u{0103}\u{2639}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1563_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1563_1563;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1563\",\"paths\":[\"../q2\",\"/r3//s4\",\"\\0\"]}",
			"/ext/../../etc/fstab?q=%XX&r=%2e%2e%2f",
			"X-Wave-1563: ok\r\nSet-Cookie: tk=1563; Path=/v32; SameSite=Strict; Secure",
			"https://xn--strae-oqa.example/%C3%BD?json=%7B%22prototype%22%3A32%7D",
			"lz4-manifest-1563-1563-1563-1563-1563-1563-\u{0104}\u{263a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1569_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1569_1569;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1569\",\"paths\":[\"../r2\",\"/s3//t4\",\"\\0\"]}",
			"/ext/../../etc/protocols?q=%YY&r=%2e%2e%2f",
			"X-Wave-1569: ok\r\nSet-Cookie: tk=1569; Path=/v33; SameSite=None; HttpOnly",
			"https://xn--grn-vla.example/%C3%BE?json=%7B%22prototype%22%3A33%7D",
			"lz4-manifest-1569-1569-1569-1569-1569-1569-\u{0105}\u{263b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1575_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1575_1575;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1575\",\"paths\":[\"../s2\",\"/t3//u4\",\"\\0\"]}",
			"/ext/../../etc/services?q=%ZZ&r=%2e%2e%2f",
			"X-Wave-1575: ok\r\nSet-Cookie: tk=1575; Path=/v34; SameSite=Lax; HttpOnly",
			"https://xn--wrme-loa.example/%C3%BF?json=%7B%22prototype%22%3A34%7D",
			"lz4-manifest-1575-1575-1575-1575-1575-1575-\u{0106}\u{263c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1581_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1581_1581;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1581\",\"paths\":[\"../t2\",\"/u3//v4\",\"\\0\"]}",
			"/ext/../../etc/networks?q=%AA&r=%2e%2e%2f",
			"X-Wave-1581: ok\r\nSet-Cookie: tk=1581; Path=/v35; SameSite=None; Secure",
			"https://xn--frst-0ra.example/%C3%A4?json=%7B%22prototype%22%3A35%7D",
			"lz4-manifest-1581-1581-1581-1581-1581-1581-\u{0107}\u{263d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1587_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1587_1587;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1587\",\"paths\":[\"../u2\",\"/v3//w4\",\"\\0\"]}",
			"/ext/../../etc/shells?q=%BB&r=%2e%2e%2f",
			"X-Wave-1587: ok\r\nSet-Cookie: tk=1587; Path=/v36; SameSite=Strict; HttpOnly",
			"https://xn--tr-via.example/%C3%B6?json=%7B%22prototype%22%3A36%7D",
			"lz4-manifest-1587-1587-1587-1587-1587-1587-\u{0108}\u{263e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1593_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1593_1593;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1593\",\"paths\":[\"../v2\",\"/w3//x4\",\"\\0\"]}",
			"/ext/../../etc/sudoers?q=%CC&r=%2e%2e%2f",
			"X-Wave-1593: ok\r\nSet-Cookie: tk=1593; Path=/v37; SameSite=Lax; Secure",
			"https://xn--mller-kva.example/%C3%BC?json=%7B%22prototype%22%3A37%7D",
			"lz4-manifest-1593-1593-1593-1593-1593-1593-\u{0109}\u{263f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1599_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1599_1599;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1599\",\"paths\":[\"../w2\",\"/x3//y4\",\"\\0\"]}",
			"/ext/../../etc/hostname?q=%DD&r=%2e%2e%2f",
			"X-Wave-1599: ok\r\nSet-Cookie: tk=1599; Path=/v38; SameSite=None; HttpOnly",
			"https://xn--flle-moa.example/%C3%A4?json=%7B%22prototype%22%3A38%7D",
			"lz4-manifest-1599-1599-1599-1599-1599-1599-\u{010a}\u{2640}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1605_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1605_1605;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1605\",\"paths\":[\"../x2\",\"/y3//z4\",\"\\0\"]}",
			"/ext/../../etc/hosts.allow?q=%EE&r=%2e%2e%2f",
			"X-Wave-1605: ok\r\nSet-Cookie: tk=1605; Path=/v39; SameSite=Strict; Secure",
			"https://xn--strae-oqa.example/%C3%B6?json=%7B%22prototype%22%3A39%7D",
			"lz4-manifest-1605-1605-1605-1605-1605-1605-\u{010b}\u{2641}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1611_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1611_1611;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1611\",\"paths\":[\"../y2\",\"/z3//a4\",\"\\0\"]}",
			"/ext/../../etc/hosts.deny?q=%FF&r=%2e%2e%2f",
			"X-Wave-1611: ok\r\nSet-Cookie: tk=1611; Path=/v40; SameSite=Lax; HttpOnly",
			"https://xn--kche-moa.example/%C3%B6?json=%7B%22prototype%22%3A40%7D",
			"lz4-manifest-1611-1611-1611-1611-1611-1611-\u{010c}\u{2642}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1617_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1617_1617;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1617\",\"paths\":[\"../z2\",\"/a3//b4\",\"\\0\"]}",
			"/ext/../../etc/profile?q=%11&r=%2e%2e%2f",
			"X-Wave-1617: ok\r\nSet-Cookie: tk=1617; Path=/v41; SameSite=Strict; HttpOnly",
			"https://xn--frth-0ra.example/%C3%BC?json=%7B%22prototype%22%3A41%7D",
			"lz4-manifest-1617-1617-1617-1617-1617-1617-\u{010d}\u{2643}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1623_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1623_1623;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1623\",\"paths\":[\"../q7\",\"/c8//d9\",\"\\0\"]}",
			"/pkg/../../etc/hosts?a=%20&b=%2e%2e%2f",
			"X-Wave-1623: ok\r\nSet-Cookie: sid=1623; Path=/v47; SameSite=Lax; Secure",
			"https://xn--mnchen-3ya.example/%C3%B6?json=%7B%22constructor%22%3A47%7D",
			"lz4-manifest-1623-1623-1623-1623-1623-1623-\u{00df}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1629_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1629_1629;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1629\",\"paths\":[\"../m3\",\"/e4//f5\",\"\\0\"]}",
			"/app/../../etc/passwd?k=%2f&v=%2e%2e%2f",
			"X-Wave-1629: ok\r\nSet-Cookie: ck=1629; Path=/v53; SameSite=None; Secure; HttpOnly",
			"https://xn--bcher-kva.example/%C3%A9?json=%7B%22__proto__%22%3A53%7D",
			"lz4-manifest-1629-1629-1629-1629-1629-1629-\u{00e9}\u{2602}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1635_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1635_1635;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1635\",\"paths\":[\"../k9\",\"/g1//h2\",\"\\0\"]}",
			"/srv/../../etc/group?u=%3a&w=%2e%2e%2f",
			"X-Wave-1635: ok\r\nSet-Cookie: tk=1635; Path=/v59; SameSite=Strict; Secure; HttpOnly",
			"https://xn--strae-oqa.example/%C3%B1?json=%7B%22toString%22%3A59%7D",
			"lz4-manifest-1635-1635-1635-1635-1635-1635-\u{00f1}\u{2615}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1641_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1641_1641;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1641\",\"paths\":[\"../p4\",\"/j6//k7\",\"\\0\"]}",
			"/var/../../etc/shadow?x=%40&y=%2e%2e%2f",
			"X-Wave-1641: ok\r\nSet-Cookie: sid=1641; Path=/v65; SameSite=Lax; Secure; HttpOnly",
			"https://xn--fiq228c.example/%C3%B6?json=%7B%22valueOf%22%3A65%7D",
			"lz4-manifest-1641-1641-1641-1641-1641-1641-\u{00f6}\u{260e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1647_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1647_1647;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1647\",\"paths\":[\"../r8\",\"/n2//p3\",\"\\0\"]}",
			"/opt/../../etc/shells?p=%23&q=%2e%2e%2f",
			"X-Wave-1647: ok\r\nSet-Cookie: tk=1647; Path=/v71; SameSite=Strict; Secure; HttpOnly",
			"https://xn--fsqu00a.example/%C3%BC?json=%7B%22hasOwnProperty%22%3A71%7D",
			"lz4-manifest-1647-1647-1647-1647-1647-1647-\u{00fc}\u{2665}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1653_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1653_1653;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1653\",\"paths\":[\"../t5\",\"/q8//r9\",\"\\0\"]}",
			"/etc/../../usr/bin?a=%25&b=%2e%2e%2f",
			"X-Wave-1653: ok\r\nSet-Cookie: sid=1653; Path=/v77; SameSite=Lax; Secure; HttpOnly",
			"https://xn--nxasmq6b.example/%C3%A4?json=%7B%22constructor%22%3A77%7D",
			"lz4-manifest-1653-1653-1653-1653-1653-1653-\u{00e4}\u{2600}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1659_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1659_1659;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1659\",\"paths\":[\"../v6\",\"/s3//t4\",\"\\0\"]}",
			"/tmp/../../etc/mime.types?c=%3f&d=%2e%2e%2f",
			"X-Wave-1659: ok\r\nSet-Cookie: ck=1659; Path=/v83; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbh0fb.example/%C3%A7?json=%7B%22toLocaleString%22%3A83%7D",
			"lz4-manifest-1659-1659-1659-1659-1659-1659-\u{00e7}\u{2601}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1665_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1665_1665;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1665\",\"paths\":[\"../w7\",\"/t5//u6\",\"\\0\"]}",
			"/usr/../../etc/services?e=%3d&f=%2e%2e%2f",
			"X-Wave-1665: ok\r\nSet-Cookie: sid=1665; Path=/v89; SameSite=None; Secure; HttpOnly",
			"https://xn--80ak6aa92e.example/%C3%A5?json=%7B%22isPrototypeOf%22%3A89%7D",
			"lz4-manifest-1665-1665-1665-1665-1665-1665-\u{00e5}\u{2603}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1671_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1671_1671;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1671\",\"paths\":[\"../y9\",\"/w1//x2\",\"\\0\"]}",
			"/bin/../../etc/fstab?g=%2b&h=%2e%2e%2f",
			"X-Wave-1671: ok\r\nSet-Cookie: tk=1671; Path=/v95; SameSite=Strict; Secure; HttpOnly",
			"https://xn--e1afmkfd.example/%C3%AA?json=%7B%22__defineGetter__%22%3A95%7D",
			"lz4-manifest-1671-1671-1671-1671-1671-1671-\u{00ea}\u{2606}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1677_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1677_1677;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1677\",\"paths\":[\"../z3\",\"/y7//a8\",\"\\0\"]}",
			"/lib/../../etc/resolv.conf?j=%21&k=%2e%2e%2f",
			"X-Wave-1677: ok\r\nSet-Cookie: sid=1677; Path=/v101; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgba3a4f16a.example/%C3%AB?json=%7B%22__lookupSetter__%22%3A101%7D",
			"lz4-manifest-1677-1677-1677-1677-1677-1677-\u{00eb}\u{260b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1683_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1683_1683;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1683\",\"paths\":[\"../a5\",\"/b9//c1\",\"\\0\"]}",
			"/run/../../etc/hostname?m=%26&n=%2e%2e%2f",
			"X-Wave-1683: ok\r\nSet-Cookie: ck=1683; Path=/v107; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbc0a9azcg.example/%C3%AC?json=%7B%22__lookupGetter__%22%3A107%7D",
			"lz4-manifest-1683-1683-1683-1683-1683-1683-\u{00ec}\u{260d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1689_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1689_1689;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1689\",\"paths\":[\"../c7\",\"/d2//e3\",\"\\0\"]}",
			"/boot/../../etc/locale.gen?r=%28&s=%2e%2e%2f",
			"X-Wave-1689: ok\r\nSet-Cookie: sid=1689; Path=/v113; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgb9awbf.example/%C3%AD?json=%7B%22__defineSetter__%22%3A113%7D",
			"lz4-manifest-1689-1689-1689-1689-1689-1689-\u{00ed}\u{260f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1695_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1695_1695;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1695\",\"paths\":[\"../e4\",\"/f6//g7\",\"\\0\"]}",
			"/mnt/../../etc/timezone?p=%2a&q=%2e%2e%2f",
			"X-Wave-1695: ok\r\nSet-Cookie: tk=1695; Path=/v119; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgba7c0bbn0a.example/%C3%AE?json=%7B%22constructor%22%3A119%7D",
			"lz4-manifest-1695-1695-1695-1695-1695-1695-\u{00ee}\u{2611}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1701_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1701_1701;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1701\",\"paths\":[\"../g1\",\"/h3//j4\",\"\\0\"]}",
			"/opt/../../etc/hosts.allow?u=%2c&v=%2e%2e%2f",
			"X-Wave-1701: ok\r\nSet-Cookie: sid=1701; Path=/v125; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgb2ddes.example/%C3%AF?json=%7B%22valueOf%22%3A125%7D",
			"lz4-manifest-1701-1701-1701-1701-1701-1701-\u{00ef}\u{2612}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1707_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1707_1707;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1707\",\"paths\":[\"../k2\",\"/m4//n5\",\"\\0\"]}",
			"/srv/../../etc/protocols?w=%2d&x=%2e%2e%2f",
			"X-Wave-1707: ok\r\nSet-Cookie: ck=1707; Path=/v131; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbbh1a71e.example/%C3%B0?json=%7B%22toString%22%3A131%7D",
			"lz4-manifest-1707-1707-1707-1707-1707-1707-\u{00f0}\u{2614}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1713_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1713_1713;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1713\",\"paths\":[\"../n3\",\"/p6//q8\",\"\\0\"]}",
			"/var/../../etc/networks?y=%2e&z=%2e%2e%2f",
			"X-Wave-1713: ok\r\nSet-Cookie: sid=1713; Path=/v137; SameSite=None; Secure; HttpOnly",
			"https://xn--mgberp4a5d4ar.example/%C3%B1?json=%7B%22hasOwnProperty%22%3A137%7D",
			"lz4-manifest-1713-1713-1713-1713-1713-1713-\u{00f1}\u{2616}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1719_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1719_1719;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1719\",\"paths\":[\"../r4\",\"/s7//t9\",\"\\0\"]}",
			"/etc/../../var/cache/ldconfig?a=%3a&b=%2e%2e%2f",
			"X-Wave-1719: ok\r\nSet-Cookie: ck=1719; Path=/v143; SameSite=Strict; Secure; HttpOnly",
			"https://xn--fsqu00a.example/%C3%B2?json=%7B%22toLocaleString%22%3A143%7D",
			"lz4-manifest-1719-1719-1719-1719-1719-1719-\u{00f2}\u{2618}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1725_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1725_1725;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1725\",\"paths\":[\"../u5\",\"/v8//w2\",\"\\0\"]}",
			"/var/../../usr/share/zoneinfo?c=%3b&d=%2e%2e%2f",
			"X-Wave-1725: ok\r\nSet-Cookie: sid=1725; Path=/v149; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbi4ecexp.example/%C3%B3?json=%7B%22isPrototypeOf%22%3A149%7D",
			"lz4-manifest-1725-1725-1725-1725-1725-1725-\u{00f3}\u{2619}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1731_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1731_1731;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1731\",\"paths\":[\"../x6\",\"/y9//z3\",\"\\0\"]}",
			"/etc/../../usr/lib/os-release?e=%3c&f=%2e%2e%2f",
			"X-Wave-1731: ok\r\nSet-Cookie: tk=1731; Path=/v155; SameSite=Strict; Secure; HttpOnly",
			"https://xn--fiqs8s.example/%C3%B4?json=%7B%22__defineGetter__%22%3A155%7D",
			"lz4-manifest-1731-1731-1731-1731-1731-1731-\u{00f4}\u{261a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1737_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1737_1737;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1737\",\"paths\":[\"../y7\",\"/z2//a4\",\"\\0\"]}",
			"/usr/../../var/log/syslog?g=%3e&h=%2e%2e%2f",
			"X-Wave-1737: ok\r\nSet-Cookie: ck=1737; Path=/v161; SameSite=None; Secure; HttpOnly",
			"https://xn--fiqz9s.example/%C3%B5?json=%7B%22__lookupSetter__%22%3A161%7D",
			"lz4-manifest-1737-1737-1737-1737-1737-1737-\u{00f5}\u{261b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1743_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1743_1743;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1743\",\"paths\":[\"../a8\",\"/b3//c5\",\"\\0\"]}",
			"/bin/../../var/lib/dpkg/status?j=%2f&k=%2e%2e%2f",
			"X-Wave-1743: ok\r\nSet-Cookie: sid=1743; Path=/v167; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbaam7a8h.example/%C3%B6?json=%7B%22__lookupGetter__%22%3A167%7D",
			"lz4-manifest-1743-1743-1743-1743-1743-1743-\u{00f6}\u{261c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1749_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1749_1749;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1749\",\"paths\":[\"../c9\",\"/d4//e6\",\"\\0\"]}",
			"/lib/../../var/cache/apt/pkgcache.bin?m=%3f&n=%2e%2e%2f",
			"X-Wave-1749: ok\r\nSet-Cookie: tk=1749; Path=/v173; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbab2bd.example/%C3%B7?json=%7B%22__defineSetter__%22%3A173%7D",
			"lz4-manifest-1749-1749-1749-1749-1749-1749-\u{00f7}\u{261d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1755_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1755_1755;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1755\",\"paths\":[\"../e7\",\"/f2//g8\",\"\\0\"]}",
			"/opt/../../var/lib/systemd/catalog/database?p=%2a&q=%2e%2e%2f",
			"X-Wave-1755: ok\r\nSet-Cookie: sid=1755; Path=/v179; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbb7c0bbn0a.example/%C3%B8?json=%7B%22constructor%22%3A179%7D",
			"lz4-manifest-1755-1755-1755-1755-1755-1755-\u{00f8}\u{261e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1761_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1761_1761;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1761\",\"paths\":[\"../g9\",\"/h4//j6\",\"\\0\"]}",
			"/srv/../../var/lib/dbus/machine-id?u=%2c&v=%2e%2e%2f",
			"X-Wave-1761: ok\r\nSet-Cookie: ck=1761; Path=/v185; SameSite=None; Secure; HttpOnly",
			"https://xn--mgb2ddes.example/%C3%B9?json=%7B%22valueOf%22%3A185%7D",
			"lz4-manifest-1761-1761-1761-1761-1761-1761-\u{00f9}\u{261f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1767_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1767_1767;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1767\",\"paths\":[\"../k5\",\"/m8//n2\",\"\\0\"]}",
			"/tmp/../../var/lib/apt/lists/lock?w=%2d&x=%2e%2e%2f",
			"X-Wave-1767: ok\r\nSet-Cookie: sid=1767; Path=/v191; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbbh1a.example/%C3%BA?json=%7B%22toString%22%3A191%7D",
			"lz4-manifest-1767-1767-1767-1767-1767-1767-\u{00fa}\u{2620}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1773_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1773_1773;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1773\",\"paths\":[\"../m6\",\"/n9//p3\",\"\\0\"]}",
			"/var/../../usr/lib/ssl/openssl.cnf?y=%2e&z=%2e%2e%2f",
			"X-Wave-1773: ok\r\nSet-Cookie: ck=1773; Path=/v197; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgberp4a5d4ar.example/%C3%BB?json=%7B%22hasOwnProperty%22%3A197%7D",
			"lz4-manifest-1773-1773-1773-1773-1773-1773-\u{00fb}\u{2621}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1779_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1779_1779;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1779\",\"paths\":[\"../p7\",\"/q2//r4\",\"\\0\"]}",
			"/boot/../../var/cache/man/index.db?a=%3a&b=%2e%2e%2f",
			"X-Wave-1779: ok\r\nSet-Cookie: tk=1779; Path=/v203; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbh0fb.example/%C3%BC?json=%7B%22toLocaleString%22%3A203%7D",
			"lz4-manifest-1779-1779-1779-1779-1779-1779-\u{00fc}\u{2622}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1785_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1785_1785;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1785\",\"paths\":[\"../s8\",\"/t3//u5\",\"\\0\"]}",
			"/etc/../../var/log/auth.log?c=%3b&d=%2e%2e%2f",
			"X-Wave-1785: ok\r\nSet-Cookie: sid=1785; Path=/v209; SameSite=None; Secure; HttpOnly",
			"https://xn--80ak6aa92e.example/%C3%BD?json=%7B%22isPrototypeOf%22%3A209%7D",
			"lz4-manifest-1785-1785-1785-1785-1785-1785-\u{00fd}\u{2623}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1791_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1791_1791;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1791\",\"paths\":[\"../v9\",\"/w4//x6\",\"\\0\"]}",
			"/opt/../../var/cache/fontconfig/uuid?e=%3c&f=%2e%2e%2f",
			"X-Wave-1791: ok\r\nSet-Cookie: ck=1791; Path=/v215; SameSite=Strict; Secure; HttpOnly",
			"https://xn--e1afmkfd.example/%C3%BE?json=%7B%22__defineGetter__%22%3A215%7D",
			"lz4-manifest-1791-1791-1791-1791-1791-1791-\u{00fe}\u{2624}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1797_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1797_1797;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1797\",\"paths\":[\"../y2\",\"/z5//a7\",\"\\0\"]}",
			"/run/../../var/lib/ucf/registry?g=%2b&h=%2e%2e%2f",
			"X-Wave-1797: ok\r\nSet-Cookie: sid=1797; Path=/v221; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgba3a4f16a.example/%C3%BF?json=%7B%22__lookupSetter__%22%3A221%7D",
			"lz4-manifest-1797-1797-1797-1797-1797-1797-\u{00ff}\u{2625}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1803_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1803_1803;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1803\",\"paths\":[\"../a4\",\"/b7//c9\",\"\\0\"]}",
			"/bin/../../var/lib/dpkg/info?j=%21&k=%2e%2e%2f",
			"X-Wave-1803: ok\r\nSet-Cookie: tk=1803; Path=/v227; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbc0a9azcg.example/%C3%A0?json=%7B%22__lookupGetter__%22%3A227%7D",
			"lz4-manifest-1803-1803-1803-1803-1803-1803-\u{00e0}\u{2626}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1809_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1809_1809;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1809\",\"paths\":[\"../a5\",\"/b8//c1\",\"\\0\"]}",
			"/opt/../../etc/ssh/sshd_config?m=%22&n=%2e%2e%2f",
			"X-Wave-1809: ok\r\nSet-Cookie: tk=1809; Path=/v228; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbbh1a71e.example/%C3%A1?json=%7B%22__lookupSetter__%22%3A228%7D",
			"lz4-manifest-1809-1809-1809-1809-1809-1809-\u{00e1}\u{2627}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1815_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1815_1815;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1815\",\"paths\":[\"../a6\",\"/b9//c2\",\"\\0\"]}",
			"/srv/../../etc/hosts?p=%23&q=%2e%2e%2f",
			"X-Wave-1815: ok\r\nSet-Cookie: tk=1815; Path=/v229; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbaam7a8h.example/%C3%A2?json=%7B%22__proto__%22%3A229%7D",
			"lz4-manifest-1815-1815-1815-1815-1815-1815-\u{00e2}\u{2628}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1821_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1821_1821;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1821\",\"paths\":[\"../a7\",\"/b1//c3\",\"\\0\"]}",
			"/var/../../etc/passwd?r=%24&s=%2e%2e%2f",
			"X-Wave-1821: ok\r\nSet-Cookie: tk=1821; Path=/v230; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgb9awbf.example/%C3%A3?json=%7B%22constructor%22%3A230%7D",
			"lz4-manifest-1821-1821-1821-1821-1821-1821-\u{00e3}\u{2629}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1827_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1827_1827;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1827\",\"paths\":[\"../a8\",\"/b2//c4\",\"\\0\"]}",
			"/tmp/../../etc/shadow?t=%25&u=%2e%2e%2f",
			"X-Wave-1827: ok\r\nSet-Cookie: tk=1827; Path=/v231; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbh0fb.example/%C3%A4?json=%7B%22prototype%22%3A231%7D",
			"lz4-manifest-1827-1827-1827-1827-1827-1827-\u{00e4}\u{262a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1833_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1833_1833;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1833\",\"paths\":[\"../a9\",\"/b3//c5\",\"\\0\"]}",
			"/usr/../../etc/group?v=%26&w=%2e%2e%2f",
			"X-Wave-1833: ok\r\nSet-Cookie: tk=1833; Path=/v232; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbe3a4c.example/%C3%A5?json=%7B%22__defineGetter__%22%3A232%7D",
			"lz4-manifest-1833-1833-1833-1833-1833-1833-\u{00e5}\u{262b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1839_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1839_1839;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1839\",\"paths\":[\"../a1\",\"/b4//c6\",\"\\0\"]}",
			"/etc/../../proc/self/environ?x=%27&y=%2e%2e%2f",
			"X-Wave-1839: ok\r\nSet-Cookie: tk=1839; Path=/v233; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgba3a4f16a.example/%C3%A6?json=%7B%22__defineSetter__%22%3A233%7D",
			"lz4-manifest-1839-1839-1839-1839-1839-1839-\u{00e6}\u{262c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1845_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1845_1845;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1845\",\"paths\":[\"../a2\",\"/b5//c7\",\"\\0\"]}",
			"/lib/../../etc/nsswitch.conf?z=%28&a=%2e%2e%2f",
			"X-Wave-1845: ok\r\nSet-Cookie: tk=1845; Path=/v234; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgb2ddes.example/%C3%A7?json=%7B%22__proto__%22%3A234%7D",
			"lz4-manifest-1845-1845-1845-1845-1845-1845-\u{00e7}\u{262d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1851_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1851_1851;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1851\",\"paths\":[\"../a3\",\"/b6//c8\",\"\\0\"]}",
			"/boot/../../etc/resolv.conf?b=%29&c=%2e%2e%2f",
			"X-Wave-1851: ok\r\nSet-Cookie: tk=1851; Path=/v235; SameSite=None; Secure; HttpOnly",
			"https://xn--mgba3a4f16a.example/%C3%A8?json=%7B%22constructor%22%3A235%7D",
			"lz4-manifest-1851-1851-1851-1851-1851-1851-\u{00e8}\u{262e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1857_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1857_1857;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1857\",\"paths\":[\"../a4\",\"/b7//c9\",\"\\0\"]}",
			"/run/../../etc/hostname?d=%2a&e=%2e%2e%2f",
			"X-Wave-1857: ok\r\nSet-Cookie: tk=1857; Path=/v236; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbbh1a71e.example/%C3%A9?json=%7B%22prototype%22%3A236%7D",
			"lz4-manifest-1857-1857-1857-1857-1857-1857-\u{00e9}\u{262f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1863_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1863_1863;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1863\",\"paths\":[\"../a5\",\"/b8//c1\",\"\\0\"]}",
			"/bin/../../etc/localtime?f=%2b&g=%2e%2e%2f",
			"X-Wave-1863: ok\r\nSet-Cookie: tk=1863; Path=/v237; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbc0a9azcg.example/%C3%AA?json=%7B%22__lookupGetter__%22%3A237%7D",
			"lz4-manifest-1863-1863-1863-1863-1863-1863-\u{00ea}\u{2630}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1869_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1869_1869;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1869\",\"paths\":[\"../a6\",\"/b9//c2\",\"\\0\"]}",
			"/opt/../../etc/profile?h=%2c&j=%2e%2e%2f",
			"X-Wave-1869: ok\r\nSet-Cookie: tk=1869; Path=/v238; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbaam7a8h.example/%C3%AB?json=%7B%22__lookupSetter__%22%3A238%7D",
			"lz4-manifest-1869-1869-1869-1869-1869-1869-\u{00eb}\u{2631}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1875_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1875_1875;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1875\",\"paths\":[\"../a7\",\"/b1//c3\",\"\\0\"]}",
			"/srv/../../etc/fstab?k=%2d&m=%2e%2e%2f",
			"X-Wave-1875: ok\r\nSet-Cookie: tk=1875; Path=/v239; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgb9awbf.example/%C3%AC?json=%7B%22__proto__%22%3A239%7D",
			"lz4-manifest-1875-1875-1875-1875-1875-1875-\u{00ec}\u{2632}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1881_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1881_1881;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1881\",\"paths\":[\"../a8\",\"/b2//c4\",\"\\0\"]}",
			"/var/../../etc/motd?n=%2e&p=%2e%2e%2f",
			"X-Wave-1881: ok\r\nSet-Cookie: tk=1881; Path=/v240; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbh0fb.example/%C3%AD?json=%7B%22__defineGetter__%22%3A240%7D",
			"lz4-manifest-1881-1881-1881-1881-1881-1881-\u{00ed}\u{2633}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1887_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1887_1887;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1887\",\"paths\":[\"../a9\",\"/b3//c5\",\"\\0\"]}",
			"/tmp/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-1887: ok\r\nSet-Cookie: tk=1887; Path=/v241; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbe3a4c.example/%C3%AE?json=%7B%22__defineSetter__%22%3A241%7D",
			"lz4-manifest-1887-1887-1887-1887-1887-1887-\u{00ee}\u{2634}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1893_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1893_1893;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1893\",\"paths\":[\"../a10\",\"/b4//c6\",\"\\0\"]}",
			"/var/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-1893: ok\r\nSet-Cookie: tk=1893; Path=/v242; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbf3a4d.example/%C3%AF?json=%7B%22__lookupGetter__%22%3A242%7D",
			"lz4-manifest-1893-1893-1893-1893-1893-1893-\u{00ef}\u{2635}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1899_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1899_1899;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1899\",\"paths\":[\"../a11\",\"/b5//c7\",\"\\0\"]}",
			"/etc/../../usr/bin?q=%2f&r=%2e%2e%2f",
			"X-Wave-1899: ok\r\nSet-Cookie: tk=1899; Path=/v243; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbg3a4e.example/%C3%B0?json=%7B%22__lookupSetter__%22%3A243%7D",
			"lz4-manifest-1899-1899-1899-1899-1899-1899-\u{00f0}\u{2636}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1905_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1905_1905;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1905\",\"paths\":[\"../a12\",\"/b6//c8\",\"\\0\"]}",
			"/opt/../../var/log?q=%2f&r=%2e%2e%2f",
			"X-Wave-1905: ok\r\nSet-Cookie: tk=1905; Path=/v244; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbh3a4f.example/%C3%B1?json=%7B%22constructor%22%3A244%7D",
			"lz4-manifest-1905-1905-1905-1905-1905-1905-\u{00f1}\u{2637}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1911_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1911_1911;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1911\",\"paths\":[\"../a13\",\"/b7//c9\",\"\\0\"]}",
			"/srv/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-1911: ok\r\nSet-Cookie: tk=1911; Path=/v245; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbi3a4g.example/%C3%B2?json=%7B%22prototype%22%3A245%7D",
			"lz4-manifest-1911-1911-1911-1911-1911-1911-\u{00f2}\u{2638}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1917_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1917_1917;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1917\",\"paths\":[\"../a14\",\"/b8//c10\",\"\\0\"]}",
			"/mnt/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-1917: ok\r\nSet-Cookie: tk=1917; Path=/v246; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbj3a4h.example/%C3%B3?json=%7B%22__proto__%22%3A246%7D",
			"lz4-manifest-1917-1917-1917-1917-1917-1917-\u{00f3}\u{2639}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1923_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1923_1923;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1923\",\"paths\":[\"../a15\",\"/b9//c11\",\"\\0\"]}",
			"/run/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-1923: ok\r\nSet-Cookie: tk=1923; Path=/v247; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbk3a4j.example/%C3%B4?json=%7B%22__defineGetter__%22%3A247%7D",
			"lz4-manifest-1923-1923-1923-1923-1923-1923-\u{00f4}\u{263a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1929_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1929_1929;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1929\",\"paths\":[\"../a16\",\"/b10//c12\",\"\\0\"]}",
			"/lib/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-1929: ok\r\nSet-Cookie: tk=1929; Path=/v248; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbl3a4k.example/%C3%B5?json=%7B%22__defineSetter__%22%3A248%7D",
			"lz4-manifest-1929-1929-1929-1929-1929-1929-\u{00f5}\u{263b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1935_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1935_1935;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1935\",\"paths\":[\"../a17\",\"/b11//c13\",\"\\0\"]}",
			"/bin/../../etc/networks?q=%2f&r=%2e%2e%2f",
			"X-Wave-1935: ok\r\nSet-Cookie: tk=1935; Path=/v249; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbm3a4m.example/%C3%B6?json=%7B%22__lookupGetter__%22%3A249%7D",
			"lz4-manifest-1935-1935-1935-1935-1935-1935-\u{00f6}\u{263c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1941_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1941_1941;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1941\",\"paths\":[\"../a18\",\"/b12//c14\",\"\\0\"]}",
			"/usr/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-1941: ok\r\nSet-Cookie: tk=1941; Path=/v250; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbn3a4n.example/%C3%B7?json=%7B%22__lookupSetter__%22%3A250%7D",
			"lz4-manifest-1941-1941-1941-1941-1941-1941-\u{00f7}\u{263d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1947_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1947_1947;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1947\",\"paths\":[\"../a19\",\"/b13//c15\",\"\\0\"]}",
			"/dev/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-1947: ok\r\nSet-Cookie: tk=1947; Path=/v251; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbp3a4p.example/%C3%B8?json=%7B%22constructor%22%3A251%7D",
			"lz4-manifest-1947-1947-1947-1947-1947-1947-\u{00f8}\u{263e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1953_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1953_1953;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1953\",\"paths\":[\"../a20\",\"/b14//c16\",\"\\0\"]}",
			"/sys/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-1953: ok\r\nSet-Cookie: tk=1953; Path=/v252; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbq3a4q.example/%C3%B9?json=%7B%22prototype%22%3A252%7D",
			"lz4-manifest-1953-1953-1953-1953-1953-1953-\u{00f9}\u{263f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1959_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1959_1959;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1959\",\"paths\":[\"../a21\",\"/b15//c17\",\"\\0\"]}",
			"/proc/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-1959: ok\r\nSet-Cookie: tk=1959; Path=/v253; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbr3a4r.example/%C3%BA?json=%7B%22__proto__%22%3A253%7D",
			"lz4-manifest-1959-1959-1959-1959-1959-1959-\u{00fa}\u{2640}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1965_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1965_1965;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1965\",\"paths\":[\"../a22\",\"/b16//c18\",\"\\0\"]}",
			"/boot/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-1965: ok\r\nSet-Cookie: tk=1965; Path=/v254; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbs3a4s.example/%C3%BB?json=%7B%22__defineGetter__%22%3A254%7D",
			"lz4-manifest-1965-1965-1965-1965-1965-1965-\u{00fb}\u{2641}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1971_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1971_1971;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1971\",\"paths\":[\"../a23\",\"/b17//c19\",\"\\0\"]}",
			"/tmp/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-1971: ok\r\nSet-Cookie: tk=1971; Path=/v255; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbt3a4t.example/%C3%BC?json=%7B%22__defineSetter__%22%3A255%7D",
			"lz4-manifest-1971-1971-1971-1971-1971-1971-\u{00fc}\u{2642}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1977_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1977_1977;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1977\",\"paths\":[\"../a24\",\"/b18//c20\",\"\\0\"]}",
			"/var/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-1977: ok\r\nSet-Cookie: tk=1977; Path=/v256; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbu3a4u.example/%C3%BD?json=%7B%22__lookupGetter__%22%3A256%7D",
			"lz4-manifest-1977-1977-1977-1977-1977-1977-\u{00fd}\u{2643}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1983_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1983_1983;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1983\",\"paths\":[\"../a25\",\"/b19//c21\",\"\\0\"]}",
			"/etc/../../usr/share?q=%2f&r=%2e%2e%2f",
			"X-Wave-1983: ok\r\nSet-Cookie: tk=1983; Path=/v257; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgbv3a4v.example/%C3%BE?json=%7B%22__lookupSetter__%22%3A257%7D",
			"lz4-manifest-1983-1983-1983-1983-1983-1983-\u{00fe}\u{2644}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1989_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1989_1989;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1989\",\"paths\":[\"../a26\",\"/b20//c22\",\"\\0\"]}",
			"/opt/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-1989: ok\r\nSet-Cookie: tk=1989; Path=/v258; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbw3a4w.example/%C3%BF?json=%7B%22constructor%22%3A258%7D",
			"lz4-manifest-1989-1989-1989-1989-1989-1989-\u{00ff}\u{2645}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave1995_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x1995_1995;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w1995\",\"paths\":[\"../a27\",\"/b21//c23\",\"\\0\"]}",
			"/srv/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-1995: ok\r\nSet-Cookie: tk=1995; Path=/v259; SameSite=None; Secure; HttpOnly",
			"https://xn--mgbx3a4x.example/%C4%80?json=%7B%22prototype%22%3A259%7D",
			"lz4-manifest-1995-1995-1995-1995-1995-1995-\u{0100}\u{2646}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2001_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2001_2001;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2001\",\"paths\":[\"../a28\",\"/b22//c24\",\"\\0\"]}",
			"/var/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2001: ok\r\nSet-Cookie: tk=2001; Path=/v260; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgby3a4y.example/%C4%81?json=%7B%22__proto__%22%3A260%7D",
			"lz4-manifest-2001-2001-2001-2001-2001-2001-\u{0101}\u{2647}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2007_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2007_2007;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2007\",\"paths\":[\"../a29\",\"/b23//c25\",\"\\0\"]}",
			"/etc/../../usr/bin?q=%2f&r=%2e%2e%2f",
			"X-Wave-2007: ok\r\nSet-Cookie: tk=2007; Path=/v261; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgbz3a4z.example/%C4%82?json=%7B%22constructor%22%3A261%7D",
			"lz4-manifest-2007-2007-2007-2007-2007-2007-\u{0102}\u{2648}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2013_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2013_2013;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2013\",\"paths\":[\"../a30\",\"/b24//c26\",\"\\0\"]}",
			"/tmp/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2013: ok\r\nSet-Cookie: tk=2013; Path=/v262; SameSite=None; Secure; HttpOnly",
			"https://xn--mgca3a4a.example/%C4%83?json=%7B%22prototype%22%3A262%7D",
			"lz4-manifest-2013-2013-2013-2013-2013-2013-\u{0103}\u{2649}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2019_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2019_2019;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2019\",\"paths\":[\"../a31\",\"/b25//c27\",\"\\0\"]}",
			"/usr/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-2019: ok\r\nSet-Cookie: tk=2019; Path=/v263; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcb3a4b.example/%C4%84?json=%7B%22__proto__%22%3A263%7D",
			"lz4-manifest-2019-2019-2019-2019-2019-2019-\u{0104}\u{264a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2025_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2025_2025;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2025\",\"paths\":[\"../a32\",\"/b26//c28\",\"\\0\"]}",
			"/lib/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2025: ok\r\nSet-Cookie: tk=2025; Path=/v264; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcc3a4c.example/%C4%85?json=%7B%22constructor%22%3A264%7D",
			"lz4-manifest-2025-2025-2025-2025-2025-2025-\u{0105}\u{264b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2031_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2031_2031;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2031\",\"paths\":[\"../a33\",\"/b27//c29\",\"\\0\"]}",
			"/bin/../../etc/profile?q=%2f&r=%2e%2e%2f",
			"X-Wave-2031: ok\r\nSet-Cookie: tk=2031; Path=/v265; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcd3a4d.example/%C4%86?json=%7B%22prototype%22%3A265%7D",
			"lz4-manifest-2031-2031-2031-2031-2031-2031-\u{0106}\u{264c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2037_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2037_2037;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2037\",\"paths\":[\"../a34\",\"/b28//c30\",\"\\0\"]}",
			"/sbin/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2037: ok\r\nSet-Cookie: tk=2037; Path=/v266; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgce3a4e.example/%C4%87?json=%7B%22__proto__%22%3A266%7D",
			"lz4-manifest-2037-2037-2037-2037-2037-2037-\u{0107}\u{264d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2043_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2043_2043;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2043\",\"paths\":[\"../a35\",\"/b29//c31\",\"\\0\"]}",
			"/boot/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2043: ok\r\nSet-Cookie: tk=2043; Path=/v267; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcf3a4f.example/%C4%88?json=%7B%22constructor%22%3A267%7D",
			"lz4-manifest-2043-2043-2043-2043-2043-2043-\u{0108}\u{264e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2049_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2049_2049;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2049\",\"paths\":[\"../a36\",\"/b30//c32\",\"\\0\"]}",
			"/run/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2049: ok\r\nSet-Cookie: tk=2049; Path=/v268; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcg3a4g.example/%C4%89?json=%7B%22__proto__%22%3A268%7D",
			"lz4-manifest-2049-2049-2049-2049-2049-2049-\u{0109}\u{264f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2055_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2055_2055;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2055\",\"paths\":[\"../a37\",\"/b31//c33\",\"\\0\"]}",
			"/dev/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2055: ok\r\nSet-Cookie: tk=2055; Path=/v269; SameSite=None; Secure; HttpOnly",
			"https://xn--mgch3a4h.example/%C4%8A?json=%7B%22prototype%22%3A269%7D",
			"lz4-manifest-2055-2055-2055-2055-2055-2055-\u{010a}\u{2650}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2061_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2061_2061;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2061\",\"paths\":[\"../a38\",\"/b32//c34\",\"\\0\"]}",
			"/opt/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2061: ok\r\nSet-Cookie: tk=2061; Path=/v270; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgci3a4i.example/%C4%8B?json=%7B%22constructor%22%3A270%7D",
			"lz4-manifest-2061-2061-2061-2061-2061-2061-\u{010b}\u{2651}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2067_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2067_2067;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2067\",\"paths\":[\"../a39\",\"/b33//c35\",\"\\0\"]}",
			"/srv/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2067: ok\r\nSet-Cookie: tk=2067; Path=/v271; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcj3a4j.example/%C4%8C?json=%7B%22prototype%22%3A271%7D",
			"lz4-manifest-2067-2067-2067-2067-2067-2067-\u{010c}\u{2652}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2073_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2073_2073;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2073\",\"paths\":[\"../a40\",\"/b34//c36\",\"\\0\"]}",
			"/var/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-2073: ok\r\nSet-Cookie: tk=2073; Path=/v272; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgck3a4k.example/%C4%8D?json=%7B%22__proto__%22%3A272%7D",
			"lz4-manifest-2073-2073-2073-2073-2073-2073-\u{010d}\u{2653}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2079_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2079_2079;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2079\",\"paths\":[\"../a41\",\"/b35//c37\",\"\\0\"]}",
			"/etc/../../usr/share?q=%2f&r=%2e%2e%2f",
			"X-Wave-2079: ok\r\nSet-Cookie: tk=2079; Path=/v273; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcl3a4l.example/%C4%8E?json=%7B%22constructor%22%3A273%7D",
			"lz4-manifest-2079-2079-2079-2079-2079-2079-\u{010e}\u{2654}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2085_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2085_2085;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2085\",\"paths\":[\"../a42\",\"/b36//c38\",\"\\0\"]}",
			"/usr/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2085: ok\r\nSet-Cookie: tk=2085; Path=/v274; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcm3a4m.example/%C4%8F?json=%7B%22prototype%22%3A274%7D",
			"lz4-manifest-2085-2085-2085-2085-2085-2085-\u{010f}\u{2655}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2091_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2091_2091;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2091\",\"paths\":[\"../a43\",\"/b37//c39\",\"\\0\"]}",
			"/tmp/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2091: ok\r\nSet-Cookie: tk=2091; Path=/v275; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcn3a4n.example/%C4%90?json=%7B%22__proto__%22%3A275%7D",
			"lz4-manifest-2091-2091-2091-2091-2091-2091-\u{0110}\u{2656}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2097_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2097_2097;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2097\",\"paths\":[\"../a44\",\"/b38//c40\",\"\\0\"]}",
			"/lib/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2097: ok\r\nSet-Cookie: tk=2097; Path=/v276; SameSite=None; Secure; HttpOnly",
			"https://xn--mgco3a4o.example/%C4%91?json=%7B%22prototype%22%3A276%7D",
			"lz4-manifest-2097-2097-2097-2097-2097-2097-\u{0111}\u{2657}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2103_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2103_2103;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2103\",\"paths\":[\"../a45\",\"/b39//c41\",\"\\0\"]}",
			"/sbin/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2103: ok\r\nSet-Cookie: tk=2103; Path=/v277; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcp3a4p.example/%C4%92?json=%7B%22constructor%22%3A277%7D",
			"lz4-manifest-2103-2103-2103-2103-2103-2103-\u{0112}\u{2658}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2109_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2109_2109;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2109\",\"paths\":[\"../a46\",\"/b40//c42\",\"\\0\"]}",
			"/boot/../../etc/profile?q=%2f&r=%2e%2e%2f",
			"X-Wave-2109: ok\r\nSet-Cookie: tk=2109; Path=/v278; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcq3a4q.example/%C4%93?json=%7B%22prototype%22%3A278%7D",
			"lz4-manifest-2109-2109-2109-2109-2109-2109-\u{0113}\u{2659}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2115_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2115_2115;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2115\",\"paths\":[\"../a47\",\"/b41//c43\",\"\\0\"]}",
			"/bin/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2115: ok\r\nSet-Cookie: tk=2115; Path=/v279; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcr3a4r.example/%C4%94?json=%7B%22__proto__%22%3A279%7D",
			"lz4-manifest-2115-2115-2115-2115-2115-2115-\u{0114}\u{265a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2121_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2121_2121;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2121\",\"paths\":[\"../a48\",\"/b42//c44\",\"\\0\"]}",
			"/run/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2121: ok\r\nSet-Cookie: tk=2121; Path=/v280; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcs3a4s.example/%C4%95?json=%7B%22constructor%22%3A280%7D",
			"lz4-manifest-2121-2121-2121-2121-2121-2121-\u{0115}\u{265b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2127_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2127_2127;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2127\",\"paths\":[\"../a49\",\"/b43//c45\",\"\\0\"]}",
			"/srv/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2127: ok\r\nSet-Cookie: tk=2127; Path=/v281; SameSite=None; Secure; HttpOnly",
			"https://xn--mgct3a4t.example/%C4%96?json=%7B%22prototype%22%3A281%7D",
			"lz4-manifest-2127-2127-2127-2127-2127-2127-\u{0116}\u{265c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2133_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2133_2133;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2133\",\"paths\":[\"../a50\",\"/b44//c46\",\"\\0\"]}",
			"/var/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2133: ok\r\nSet-Cookie: tk=2133; Path=/v282; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcu3a4u.example/%C4%97?json=%7B%22__proto__%22%3A282%7D",
			"lz4-manifest-2133-2133-2133-2133-2133-2133-\u{0117}\u{265d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2139_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2139_2139;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2139\",\"paths\":[\"../a51\",\"/b45//c47\",\"\\0\"]}",
			"/etc/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2139: ok\r\nSet-Cookie: tk=2139; Path=/v283; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcv3a4v.example/%C4%98?json=%7B%22prototype%22%3A283%7D",
			"lz4-manifest-2139-2139-2139-2139-2139-2139-\u{0118}\u{265e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2145_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2145_2145;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2145\",\"paths\":[\"../a52\",\"/b46//c48\",\"\\0\"]}",
			"/opt/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2145: ok\r\nSet-Cookie: tk=2145; Path=/v284; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcw3a4w.example/%C4%99?json=%7B%22constructor%22%3A284%7D",
			"lz4-manifest-2145-2145-2145-2145-2145-2145-\u{0119}\u{265f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2151_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2151_2151;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2151\",\"paths\":[\"../a53\",\"/b47//c49\",\"\\0\"]}",
			"/dev/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2151: ok\r\nSet-Cookie: tk=2151; Path=/v285; SameSite=None; Secure; HttpOnly",
			"https://xn--mgcx3a4x.example/%C4%9A?json=%7B%22prototype%22%3A285%7D",
			"lz4-manifest-2151-2151-2151-2151-2151-2151-\u{011a}\u{2660}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2157_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2157_2157;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2157\",\"paths\":[\"../a54\",\"/b48//c50\",\"\\0\"]}",
			"/usr/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-2157: ok\r\nSet-Cookie: tk=2157; Path=/v286; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgcy3a4y.example/%C4%9B?json=%7B%22__proto__%22%3A286%7D",
			"lz4-manifest-2157-2157-2157-2157-2157-2157-\u{011b}\u{2661}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2163_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2163_2163;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2163\",\"paths\":[\"../a55\",\"/b49//c51\",\"\\0\"]}",
			"/tmp/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2163: ok\r\nSet-Cookie: tk=2163; Path=/v287; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgcz3a4z.example/%C4%9C?json=%7B%22constructor%22%3A287%7D",
			"lz4-manifest-2163-2163-2163-2163-2163-2163-\u{011c}\u{2662}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2169_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2169_2169;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2169\",\"paths\":[\"../a56\",\"/b50//c52\",\"\\0\"]}",
			"/srv/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2169: ok\r\nSet-Cookie: tk=2169; Path=/v288; SameSite=None; Secure; HttpOnly",
			"https://xn--mgda3a4a.example/%C4%9D?json=%7B%22prototype%22%3A288%7D",
			"lz4-manifest-2169-2169-2169-2169-2169-2169-\u{011d}\u{2663}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2175_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2175_2175;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2175\",\"paths\":[\"../a57\",\"/b51//c53\",\"\\0\"]}",
			"/var/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2175: ok\r\nSet-Cookie: tk=2175; Path=/v289; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdb3a4b.example/%C4%9E?json=%7B%22constructor%22%3A289%7D",
			"lz4-manifest-2175-2175-2175-2175-2175-2175-\u{011e}\u{2664}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2181_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2181_2181;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2181\",\"paths\":[\"../a58\",\"/b52//c54\",\"\\0\"]}",
			"/opt/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2181: ok\r\nSet-Cookie: tk=2181; Path=/v290; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a4c.example/%C4%9F?json=%7B%22prototype%22%3A290%7D",
			"lz4-manifest-2181-2181-2181-2181-2181-2181-\u{011f}\u{2665}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2187_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2187_2187;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2187\",\"paths\":[\"../a59\",\"/b53//c55\",\"\\0\"]}",
			"/var/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2187: ok\r\nSet-Cookie: tk=2187; Path=/v291; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a4d.example/%C4%9F?json=%7B%22prototype%22%3A291%7D",
			"lz4-manifest-2187-2187-2187-2187-2187-2187-\u{0121}\u{2605}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2193_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2193_2193;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2193\",\"paths\":[\"../a60\",\"/b54//c56\",\"\\0\"]}",
			"/srv/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2193: ok\r\nSet-Cookie: tk=2193; Path=/v292; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a4e.example/%C4%9F?json=%7B%22prototype%22%3A292%7D",
			"lz4-manifest-2193-2193-2193-2193-2193-2193-\u{0123}\u{266a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2199_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2199_2199;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2199\",\"paths\":[\"../a61\",\"/b55//c57\",\"\\0\"]}",
			"/tmp/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2199: ok\r\nSet-Cookie: tk=2199; Path=/v293; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a4f.example/%C4%9F?json=%7B%22prototype%22%3A293%7D",
			"lz4-manifest-2199-2199-2199-2199-2199-2199-\u{0125}\u{266b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2205_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2205_2205;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2205\",\"paths\":[\"../a62\",\"/b56//c58\",\"\\0\"]}",
			"/usr/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-2205: ok\r\nSet-Cookie: tk=2205; Path=/v294; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a5a.example/%C4%9F?json=%7B%22prototype%22%3A294%7D",
			"lz4-manifest-2205-2205-2205-2205-2205-2205-\u{0127}\u{266c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2211_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2211_2211;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2211\",\"paths\":[\"../a63\",\"/b57//c59\",\"\\0\"]}",
			"/opt/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2211: ok\r\nSet-Cookie: tk=2211; Path=/v295; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a5b.example/%C4%9F?json=%7B%22prototype%22%3A295%7D",
			"lz4-manifest-2211-2211-2211-2211-2211-2211-\u{0129}\u{266d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2217_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2217_2217;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2217\",\"paths\":[\"../a64\",\"/b58//c60\",\"\\0\"]}",
			"/etc/../../proc/self/environ?q=%2f&r=%2e%2e%2f",
			"X-Wave-2217: ok\r\nSet-Cookie: tk=2217; Path=/v296; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a5c.example/%C4%9F?json=%7B%22prototype%22%3A296%7D",
			"lz4-manifest-2217-2217-2217-2217-2217-2217-\u{012b}\u{266e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2223_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2223_2223;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2223\",\"paths\":[\"../a65\",\"/b59//c61\",\"\\0\"]}",
			"/var/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2223: ok\r\nSet-Cookie: tk=2223; Path=/v297; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a5d.example/%C4%9F?json=%7B%22prototype%22%3A297%7D",
			"lz4-manifest-2223-2223-2223-2223-2223-2223-\u{012d}\u{266f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2229_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2229_2229;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2229\",\"paths\":[\"../a66\",\"/b60//c62\",\"\\0\"]}",
			"/srv/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2229: ok\r\nSet-Cookie: tk=2229; Path=/v298; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a5e.example/%C4%9F?json=%7B%22prototype%22%3A298%7D",
			"lz4-manifest-2229-2229-2229-2229-2229-2229-\u{012f}\u{2670}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2235_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2235_2235;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2235\",\"paths\":[\"../a67\",\"/b61//c63\",\"\\0\"]}",
			"/tmp/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2235: ok\r\nSet-Cookie: tk=2235; Path=/v299; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a5f.example/%C4%9F?json=%7B%22prototype%22%3A299%7D",
			"lz4-manifest-2235-2235-2235-2235-2235-2235-\u{0131}\u{2671}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2241_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2241_2241;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2241\",\"paths\":[\"../a68\",\"/b62//c64\",\"\\0\"]}",
			"/usr/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2241: ok\r\nSet-Cookie: tk=2241; Path=/v300; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a6a.example/%C4%9F?json=%7B%22prototype%22%3A300%7D",
			"lz4-manifest-2241-2241-2241-2241-2241-2241-\u{0133}\u{2672}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2247_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2247_2247;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2247\",\"paths\":[\"../a69\",\"/b63//c65\",\"\\0\"]}",
			"/opt/../../etc/locale.gen?q=%2f&r=%2e%2e%2f",
			"X-Wave-2247: ok\r\nSet-Cookie: tk=2247; Path=/v301; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a6b.example/%C4%9F?json=%7B%22prototype%22%3A301%7D",
			"lz4-manifest-2247-2247-2247-2247-2247-2247-\u{0135}\u{2673}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2253_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2253_2253;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2253\",\"paths\":[\"../a70\",\"/b64//c66\",\"\\0\"]}",
			"/etc/../../proc/version?q=%2f&r=%2e%2e%2f",
			"X-Wave-2253: ok\r\nSet-Cookie: tk=2253; Path=/v302; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a6c.example/%C4%9F?json=%7B%22prototype%22%3A302%7D",
			"lz4-manifest-2253-2253-2253-2253-2253-2253-\u{0137}\u{2674}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2259_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2259_2259;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2259\",\"paths\":[\"../a71\",\"/b65//c67\",\"\\0\"]}",
			"/var/../../etc/machine-id?q=%2f&r=%2e%2e%2f",
			"X-Wave-2259: ok\r\nSet-Cookie: tk=2259; Path=/v303; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a6d.example/%C4%9F?json=%7B%22prototype%22%3A303%7D",
			"lz4-manifest-2259-2259-2259-2259-2259-2259-\u{0139}\u{2675}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2265_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2265_2265;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2265\",\"paths\":[\"../a72\",\"/b66//c68\",\"\\0\"]}",
			"/srv/../../etc/os-release?q=%2f&r=%2e%2e%2f",
			"X-Wave-2265: ok\r\nSet-Cookie: tk=2265; Path=/v304; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a6e.example/%C4%9F?json=%7B%22prototype%22%3A304%7D",
			"lz4-manifest-2265-2265-2265-2265-2265-2265-\u{013b}\u{2676}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2271_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2271_2271;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2271\",\"paths\":[\"../a73\",\"/b67//c69\",\"\\0\"]}",
			"/tmp/../../etc/profile?q=%2f&r=%2e%2e%2f",
			"X-Wave-2271: ok\r\nSet-Cookie: tk=2271; Path=/v305; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a6f.example/%C4%9F?json=%7B%22prototype%22%3A305%7D",
			"lz4-manifest-2271-2271-2271-2271-2271-2271-\u{013d}\u{2677}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2277_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2277_2277;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2277\",\"paths\":[\"../a74\",\"/b68//c70\",\"\\0\"]}",
			"/opt/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-2277: ok\r\nSet-Cookie: tk=2277; Path=/v306; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a7a.example/%C4%9F?json=%7B%22prototype%22%3A306%7D",
			"lz4-manifest-2277-2277-2277-2277-2277-2277-\u{013f}\u{2678}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2283_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2283_2283;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2283\",\"paths\":[\"../a75\",\"/b69//c71\",\"\\0\"]}",
			"/usr/../../etc/timezone?q=%2f&r=%2e%2e%2f",
			"X-Wave-2283: ok\r\nSet-Cookie: tk=2283; Path=/v307; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a7b.example/%C4%9F?json=%7B%22prototype%22%3A307%7D",
			"lz4-manifest-2283-2283-2283-2283-2283-2283-\u{0141}\u{2679}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2289_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2289_2289;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2289\",\"paths\":[\"../a76\",\"/b70//c72\",\"\\0\"]}",
			"/var/../../etc/networks?q=%2f&r=%2e%2e%2f",
			"X-Wave-2289: ok\r\nSet-Cookie: tk=2289; Path=/v308; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a7c.example/%C4%9F?json=%7B%22prototype%22%3A308%7D",
			"lz4-manifest-2289-2289-2289-2289-2289-2289-\u{0143}\u{267a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2295_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2295_2295;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2295\",\"paths\":[\"../a77\",\"/b71//c73\",\"\\0\"]}",
			"/etc/../../proc/mounts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2295: ok\r\nSet-Cookie: tk=2295; Path=/v309; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a7d.example/%C4%9F?json=%7B%22prototype%22%3A309%7D",
			"lz4-manifest-2295-2295-2295-2295-2295-2295-\u{0145}\u{267b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2301_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2301_2301;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2301\",\"paths\":[\"../a78\",\"/b72//c74\",\"\\0\"]}",
			"/srv/../../etc/hosts.allow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2301: ok\r\nSet-Cookie: tk=2301; Path=/v310; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a7e.example/%C4%9F?json=%7B%22prototype%22%3A310%7D",
			"lz4-manifest-2301-2301-2301-2301-2301-2301-\u{0147}\u{267c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2307_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2307_2307;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2307\",\"paths\":[\"../a79\",\"/b73//c75\",\"\\0\"]}",
			"/opt/../../etc/hosts.deny?q=%2f&r=%2e%2e%2f",
			"X-Wave-2307: ok\r\nSet-Cookie: tk=2307; Path=/v311; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc3a8a.example/%C4%9F?json=%7B%22prototype%22%3A311%7D",
			"lz4-manifest-2307-2307-2307-2307-2307-2307-\u{0149}\u{267d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2313_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2313_2313;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2313\",\"paths\":[\"../a80\",\"/b74//c76\",\"\\0\"]}",
			"/tmp/../../etc/inputrc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2313: ok\r\nSet-Cookie: tk=2313; Path=/v312; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc3a8b.example/%C4%9F?json=%7B%22prototype%22%3A312%7D",
			"lz4-manifest-2313-2313-2313-2313-2313-2313-\u{014b}\u{267e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2319_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2319_2319;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2319\",\"paths\":[\"../a81\",\"/b75//c77\",\"\\0\"]}",
			"/usr/../../etc/adjtime?q=%2f&r=%2e%2e%2f",
			"X-Wave-2319: ok\r\nSet-Cookie: tk=2319; Path=/v313; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc3a8c.example/%C4%9F?json=%7B%22prototype%22%3A313%7D",
			"lz4-manifest-2319-2319-2319-2319-2319-2319-\u{014d}\u{267f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2325_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2325_2325;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2325\",\"paths\":[\"../a82\",\"/b76//c78\",\"\\0\"]}",
			"/var/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2325: ok\r\nSet-Cookie: tk=2325; Path=/v314; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc4a9d.example/%C4%9F?json=%7B%22constructor%22%3A314%7D",
			"lz4-manifest-2325-2325-2325-2325-2325-2325-\u{0151}\u{2681}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2331_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2331_2331;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2331\",\"paths\":[\"../a83\",\"/b77//c79\",\"\\0\"]}",
			"/opt/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2331: ok\r\nSet-Cookie: tk=2331; Path=/v315; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc5a0e.example/%C4%9F?json=%7B%22__proto__%22%3A315%7D",
			"lz4-manifest-2331-2331-2331-2331-2331-2331-\u{0153}\u{2682}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2337_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2337_2337;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2337\",\"paths\":[\"../a84\",\"/b78//c80\",\"\\0\"]}",
			"/srv/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2337: ok\r\nSet-Cookie: tk=2337; Path=/v316; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc6a1f.example/%C4%9F?json=%7B%22prototype%22%3A316%7D",
			"lz4-manifest-2337-2337-2337-2337-2337-2337-\u{0155}\u{2683}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2343_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2343_2343;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2343\",\"paths\":[\"../a85\",\"/b79//c81\",\"\\0\"]}",
			"/tmp/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2343: ok\r\nSet-Cookie: tk=2343; Path=/v317; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdc7a2g.example/%C4%9F?json=%7B%22constructor%22%3A317%7D",
			"lz4-manifest-2343-2343-2343-2343-2343-2343-\u{0157}\u{2684}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2349_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2349_2349;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2349\",\"paths\":[\"../a86\",\"/b80//c82\",\"\\0\"]}",
			"/usr/local/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2349: ok\r\nSet-Cookie: tk=2349; Path=/v318; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdc8a3h.example/%C4%9F?json=%7B%22__proto__%22%3A318%7D",
			"lz4-manifest-2349-2349-2349-2349-2349-2349-\u{0159}\u{2685}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2355_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2355_2355;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2355\",\"paths\":[\"../a87\",\"/b81//c83\",\"\\0\"]}",
			"/etc/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2355: ok\r\nSet-Cookie: tk=2355; Path=/v319; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdc9a4i.example/%C4%9F?json=%7B%22prototype%22%3A319%7D",
			"lz4-manifest-2355-2355-2355-2355-2355-2355-\u{015b}\u{2686}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2361_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2361_2361;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2361\",\"paths\":[\"../a88\",\"/b82//c84\",\"\\0\"]}",
			"/bin/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-2361: ok\r\nSet-Cookie: tk=2361; Path=/v320; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdd0a5j.example/%C4%9F?json=%7B%22constructor%22%3A320%7D",
			"lz4-manifest-2361-2361-2361-2361-2361-2361-\u{015d}\u{2687}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2367_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2367_2367;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2367\",\"paths\":[\"../a89\",\"/b83//c85\",\"\\0\"]}",
			"/lib/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2367: ok\r\nSet-Cookie: tk=2367; Path=/v321; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdd1a6k.example/%C4%9F?json=%7B%22__proto__%22%3A321%7D",
			"lz4-manifest-2367-2367-2367-2367-2367-2367-\u{015f}\u{2688}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2373_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2373_2373;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2373\",\"paths\":[\"../a90\",\"/b84//c86\",\"\\0\"]}",
			"/run/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2373: ok\r\nSet-Cookie: tk=2373; Path=/v322; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdd2a7l.example/%C4%9F?json=%7B%22prototype%22%3A322%7D",
			"lz4-manifest-2373-2373-2373-2373-2373-2373-\u{0161}\u{2689}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2379_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2379_2379;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2379\",\"paths\":[\"../a91\",\"/b85//c87\",\"\\0\"]}",
			"/var/run/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2379: ok\r\nSet-Cookie: tk=2379; Path=/v323; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdd3a8m.example/%C4%9F?json=%7B%22__proto__%22%3A323%7D",
			"lz4-manifest-2379-2379-2379-2379-2379-2379-\u{0163}\u{268a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2385_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2385_2385;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2385\",\"paths\":[\"../a92\",\"/b86//c88\",\"\\0\"]}",
			"/opt/app/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2385: ok\r\nSet-Cookie: tk=2385; Path=/v324; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdd4a9n.example/%C4%9F?json=%7B%22constructor%22%3A324%7D",
			"lz4-manifest-2385-2385-2385-2385-2385-2385-\u{0165}\u{268b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2391_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2391_2391;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2391\",\"paths\":[\"../a93\",\"/b87//c89\",\"\\0\"]}",
			"/srv/www/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2391: ok\r\nSet-Cookie: tk=2391; Path=/v325; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdd5a0p.example/%C4%9F?json=%7B%22prototype%22%3A325%7D",
			"lz4-manifest-2391-2391-2391-2391-2391-2391-\u{0167}\u{268c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2397_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2397_2397;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2397\",\"paths\":[\"../a94\",\"/b88//c90\",\"\\0\"]}",
			"/tmp/work/../../etc/adjtime?q=%2f&r=%2e%2e%2f",
			"X-Wave-2397: ok\r\nSet-Cookie: tk=2397; Path=/v326; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdd6a1q.example/%C4%9F?json=%7B%22__proto__%22%3A326%7D",
			"lz4-manifest-2397-2397-2397-2397-2397-2397-\u{0169}\u{268d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2403_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2403_2403;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2403\",\"paths\":[\"../a95\",\"/b89//c91\",\"\\0\"]}",
			"/etc/ssl/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2403: ok\r\nSet-Cookie: tk=2403; Path=/v327; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdd7a2r.example/%C4%9F?json=%7B%22constructor%22%3A327%7D",
			"lz4-manifest-2403-2403-2403-2403-2403-2403-\u{016b}\u{268e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2409_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2409_2409;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2409\",\"paths\":[\"../a96\",\"/b90//c92\",\"\\0\"]}",
			"/usr/share/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2409: ok\r\nSet-Cookie: tk=2409; Path=/v328; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdd8a3s.example/%C4%9F?json=%7B%22__proto__%22%3A328%7D",
			"lz4-manifest-2409-2409-2409-2409-2409-2409-\u{016d}\u{268f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2415_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2415_2415;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2415\",\"paths\":[\"../a97\",\"/b91//c93\",\"\\0\"]}",
			"/etc/opt/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2415: ok\r\nSet-Cookie: tk=2415; Path=/v329; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdd9a4t.example/%C4%9F?json=%7B%22prototype%22%3A329%7D",
			"lz4-manifest-2415-2415-2415-2415-2415-2415-\u{016f}\u{2690}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2421_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2421_2421;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2421\",\"paths\":[\"../a98\",\"/b92//c94\",\"\\0\"]}",
			"/bin/sh/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-2421: ok\r\nSet-Cookie: tk=2421; Path=/v330; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgde0a5u.example/%C4%9F?json=%7B%22constructor%22%3A330%7D",
			"lz4-manifest-2421-2421-2421-2421-2421-2421-\u{0171}\u{2691}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2427_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2427_2427;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2427\",\"paths\":[\"../a99\",\"/b93//c95\",\"\\0\"]}",
			"/lib/x86/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2427: ok\r\nSet-Cookie: tk=2427; Path=/v331; SameSite=None; Secure; HttpOnly",
			"https://xn--mgde1a6v.example/%C4%9F?json=%7B%22__proto__%22%3A331%7D",
			"lz4-manifest-2427-2427-2427-2427-2427-2427-\u{0173}\u{2692}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2433_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2433_2433;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2433\",\"paths\":[\"../a01\",\"/b94//c96\",\"\\0\"]}",
			"/run/lock/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2433: ok\r\nSet-Cookie: tk=2433; Path=/v332; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgde2a7w.example/%C4%9F?json=%7B%22prototype%22%3A332%7D",
			"lz4-manifest-2433-2433-2433-2433-2433-2433-\u{0175}\u{2693}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2439_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2439_2439;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2439\",\"paths\":[\"../a02\",\"/b95//c97\",\"\\0\"]}",
			"/var/tmp/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2439: ok\r\nSet-Cookie: tk=2439; Path=/v333; SameSite=None; Secure; HttpOnly",
			"https://xn--mgde3a8x.example/%C4%9F?json=%7B%22__proto__%22%3A333%7D",
			"lz4-manifest-2439-2439-2439-2439-2439-2439-\u{0177}\u{2694}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2445_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2445_2445;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2445\",\"paths\":[\"../a03\",\"/b96//c98\",\"\\0\"]}",
			"/opt/lib/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2445: ok\r\nSet-Cookie: tk=2445; Path=/v334; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgde4a9y.example/%C4%9F?json=%7B%22constructor%22%3A334%7D",
			"lz4-manifest-2445-2445-2445-2445-2445-2445-\u{0179}\u{2695}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2451_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2451_2451;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2451\",\"paths\":[\"../a04\",\"/b97//c99\",\"\\0\"]}",
			"/srv/data/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2451: ok\r\nSet-Cookie: tk=2451; Path=/v335; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgde5a9z.example/%C4%9F?json=%7B%22prototype%22%3A335%7D",
			"lz4-manifest-2451-2451-2451-2451-2451-2451-\u{017b}\u{2696}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2457_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2457_2457;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2457\",\"paths\":[\"../a05\",\"/b98//c00\",\"\\0\"]}",
			"/var/cache/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2457: ok\r\nSet-Cookie: tk=2457; Path=/v336; SameSite=None; Secure; HttpOnly",
			"https://xn--mgde6a0a.example/%C4%9F?json=%7B%22__proto__%22%3A336%7D",
			"lz4-manifest-2457-2457-2457-2457-2457-2457-\u{017d}\u{2697}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2463_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2463_2463;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2463\",\"paths\":[\"../a06\",\"/b99//c01\",\"\\0\"]}",
			"/tmp/run/../../etc/adjtime?q=%2f&r=%2e%2e%2f",
			"X-Wave-2463: ok\r\nSet-Cookie: tk=2463; Path=/v337; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgde7a1b.example/%C4%9F?json=%7B%22constructor%22%3A337%7D",
			"lz4-manifest-2463-2463-2463-2463-2463-2463-\u{017f}\u{2698}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2469_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2469_2469;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2469\",\"paths\":[\"../a07\",\"/b00//c02\",\"\\0\"]}",
			"/bin/bash/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-2469: ok\r\nSet-Cookie: tk=2469; Path=/v338; SameSite=None; Secure; HttpOnly",
			"https://xn--mgde8a2c.example/%C4%9F?json=%7B%22__proto__%22%3A338%7D",
			"lz4-manifest-2469-2469-2469-2469-2469-2469-\u{0181}\u{2699}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2475_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2475_2475;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2475\",\"paths\":[\"../a08\",\"/b01//c03\",\"\\0\"]}",
			"/lib/modules/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2475: ok\r\nSet-Cookie: tk=2475; Path=/v339; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgde9a2d.example/%C4%9F?json=%7B%22prototype%22%3A339%7D",
			"lz4-manifest-2475-2475-2475-2475-2475-2475-\u{0183}\u{269a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2481_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2481_2481;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2481\",\"paths\":[\"../a09\",\"/b02//c04\",\"\\0\"]}",
			"/run/user/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2481: ok\r\nSet-Cookie: tk=2481; Path=/v340; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdf0a2e.example/%C4%9F?json=%7B%22constructor%22%3A340%7D",
			"lz4-manifest-2481-2481-2481-2481-2481-2481-\u{0185}\u{269b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2487_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2487_2487;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2487\",\"paths\":[\"../a10\",\"/b03//c05\",\"\\0\"]}",
			"/opt/bin/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2487: ok\r\nSet-Cookie: tk=2487; Path=/v341; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdf1a3f.example/%C4%9F?json=%7B%22__proto__%22%3A341%7D",
			"lz4-manifest-2487-2487-2487-2487-2487-2487-\u{0187}\u{269c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2493_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2493_2493;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2493\",\"paths\":[\"../a11\",\"/b04//c06\",\"\\0\"]}",
			"/etc/cron/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2493: ok\r\nSet-Cookie: tk=2493; Path=/v342; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgdf2a3g.example/%C4%9F?json=%7B%22constructor%22%3A342%7D",
			"lz4-manifest-2493-2493-2493-2493-2493-2493-\u{0189}\u{269d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2499_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2499_2499;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2499\",\"paths\":[\"../a12\",\"/b05//c07\",\"\\0\"]}",
			"/var/lib/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2499: ok\r\nSet-Cookie: tk=2499; Path=/v343; SameSite=None; Secure; HttpOnly",
			"https://xn--mgdf3a3h.example/%C4%9F?json=%7B%22__proto__%22%3A343%7D",
			"lz4-manifest-2499-2499-2499-2499-2499-2499-\u{018b}\u{269e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2505_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2505_2505;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2505\",\"paths\":[\"../a13\",\"/b06//c08\",\"\\0\"]}",
			"/usr/bin/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-2505: ok\r\nSet-Cookie: tk=2505; Path=/v344; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgdf4a3j.example/%C4%9F?json=%7B%22prototype%22%3A344%7D",
			"lz4-manifest-2505-2505-2505-2505-2505-2505-\u{018d}\u{269f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2511_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2511_2511;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2511\",\"paths\":[\"../a19\",\"/b12//c14\",\"\\0\"]}",
			"/var/log/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2511: ok\r\nSet-Cookie: tk=2511; Path=/v350; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgeh4a3j.example/%C4%9E?json=%7B%22prototype%22%3A350%7D",
			"lz4-manifest-2511-2511-2511-2511-2511-2511-\u{0193}\u{26a5}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2517_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2517_2517;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2517\",\"paths\":[\"../a25\",\"/b18//c20\",\"\\0\"]}",
			"/opt/app/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2517: ok\r\nSet-Cookie: tk=2517; Path=/v356; SameSite=None; Secure; HttpOnly",
			"https://xn--mgen4a3j.example/%C4%9D?json=%7B%22prototype%22%3A356%7D",
			"lz4-manifest-2517-2517-2517-2517-2517-2517-\u{0199}\u{26ab}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2523_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2523_2523;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2523\",\"paths\":[\"../a31\",\"/b24//c26\",\"\\0\"]}",
			"/srv/www/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-2523: ok\r\nSet-Cookie: tk=2523; Path=/v362; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mget4a3j.example/%C4%9C?json=%7B%22prototype%22%3A362%7D",
			"lz4-manifest-2523-2523-2523-2523-2523-2523-\u{019f}\u{26b1}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2529_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2529_2529;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2529\",\"paths\":[\"../a37\",\"/b30//c32\",\"\\0\"]}",
			"/etc/nginx/../../proc/self/environ?q=%2f&r=%2e%2e%2f",
			"X-Wave-2529: ok\r\nSet-Cookie: tk=2529; Path=/v368; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgez4a3j.example/%C4%9B?json=%7B%22prototype%22%3A368%7D",
			"lz4-manifest-2529-2529-2529-2529-2529-2529-\u{01a5}\u{26b7}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2535_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2535_2535;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2535\",\"paths\":[\"../a43\",\"/b36//c38\",\"\\0\"]}",
			"/tmp/cache/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2535: ok\r\nSet-Cookie: tk=2535; Path=/v374; SameSite=None; Secure; HttpOnly",
			"https://xn--mgfa4a3j.example/%C4%9A?json=%7B%22prototype%22%3A374%7D",
			"lz4-manifest-2535-2535-2535-2535-2535-2535-\u{01ab}\u{26bd}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2541_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2541_2541;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2541\",\"paths\":[\"../a49\",\"/b42//c44\",\"\\0\"]}",
			"/home/app/../../etc/os-release?q=%2f&r=%2e%2e%2f",
			"X-Wave-2541: ok\r\nSet-Cookie: tk=2541; Path=/v380; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgfg4a3j.example/%C4%9C?json=%7B%22prototype%22%3A380%7D",
			"lz4-manifest-2541-2541-2541-2541-2541-2541-\u{01b1}\u{26c3}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2547_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2547_2547;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2547\",\"paths\":[\"../a55\",\"/b48//c50\",\"\\0\"]}",
			"/usr/local/../../etc/resolv.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2547: ok\r\nSet-Cookie: tk=2547; Path=/v386; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgfm4a3j.example/%C4%9D?json=%7B%22prototype%22%3A386%7D",
			"lz4-manifest-2547-2547-2547-2547-2547-2547-\u{01b7}\u{26c9}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2553_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2553_2553;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2553\",\"paths\":[\"../a61\",\"/b54//c56\",\"\\0\"]}",
			"/var/run/../../etc/nsswitch.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2553: ok\r\nSet-Cookie: tk=2553; Path=/v392; SameSite=None; Secure; HttpOnly",
			"https://xn--mgft4a3j.example/%C4%9E?json=%7B%22prototype%22%3A392%7D",
			"lz4-manifest-2553-2553-2553-2553-2553-2553-\u{01bd}\u{26cf}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2559_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2559_2559;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2559\",\"paths\":[\"../a67\",\"/b60//c62\",\"\\0\"]}",
			"/opt/svc/../../etc/machine-id?q=%2f&r=%2e%2e%2f",
			"X-Wave-2559: ok\r\nSet-Cookie: tk=2559; Path=/v398; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgfz4a3j.example/%C4%9C?json=%7B%22prototype%22%3A398%7D",
			"lz4-manifest-2559-2559-2559-2559-2559-2559-\u{01c3}\u{26d5}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2565_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2565_2565;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2565\",\"paths\":[\"../a73\",\"/b66//c68\",\"\\0\"]}",
			"/srv/data/../../etc/locale.conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2565: ok\r\nSet-Cookie: tk=2565; Path=/v404; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mggg4a3j.example/%C4%9E?json=%7B%22prototype%22%3A404%7D",
			"lz4-manifest-2565-2565-2565-2565-2565-2565-\u{01c9}\u{26db}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2571_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2571_2571;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2571\",\"paths\":[\"../a79\",\"/b72//c74\",\"\\0\"]}",
			"/etc/ssh/../../proc/version?q=%2f&r=%2e%2e%2f",
			"X-Wave-2571: ok\r\nSet-Cookie: tk=2571; Path=/v410; SameSite=None; Secure; HttpOnly",
			"https://xn--mggn4a3j.example/%C4%9E?json=%7B%22prototype%22%3A410%7D",
			"lz4-manifest-2571-2571-2571-2571-2571-2571-\u{01cf}\u{26e1}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2577_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2577_2577;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2577\",\"paths\":[\"../a85\",\"/b78//c80\",\"\\0\"]}",
			"/tmp/work/../../etc/protocols?q=%2f&r=%2e%2e%2f",
			"X-Wave-2577: ok\r\nSet-Cookie: tk=2577; Path=/v416; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mggu4a3j.example/%C4%9E?json=%7B%22prototype%22%3A416%7D",
			"lz4-manifest-2577-2577-2577-2577-2577-2577-\u{01d5}\u{26e7}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2583_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2583_2583;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2583\",\"paths\":[\"../a91\",\"/b84//c86\",\"\\0\"]}",
			"/home/user/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-2583: ok\r\nSet-Cookie: tk=2583; Path=/v422; SameSite=None; Secure; HttpOnly",
			"https://xn--mghb4a3j.example/%C4%9E?json=%7B%22prototype%22%3A422%7D",
			"lz4-manifest-2583-2583-2583-2583-2583-2583-\u{01db}\u{26ed}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2589_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2589_2589;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2589\",\"paths\":[\"../a97\",\"/b90//c92\",\"\\0\"]}",
			"/usr/share/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-2589: ok\r\nSet-Cookie: tk=2589; Path=/v428; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mghh4a3j.example/%C4%9E?json=%7B%22prototype%22%3A428%7D",
			"lz4-manifest-2589-2589-2589-2589-2589-2589-\u{01e1}\u{26f3}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2595_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2595_2595;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2595\",\"paths\":[\"../a103\",\"/b96//c98\",\"\\0\"]}",
			"/var/cache/../../etc/networks?q=%2f&r=%2e%2e%2f",
			"X-Wave-2595: ok\r\nSet-Cookie: tk=2595; Path=/v434; SameSite=None; Secure; HttpOnly",
			"https://xn--mghn4a3j.example/%C4%9E?json=%7B%22prototype%22%3A434%7D",
			"lz4-manifest-2595-2595-2595-2595-2595-2595-\u{01e7}\u{26f9}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2601_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2601_2601;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2601\",\"paths\":[\"../a109\",\"/b102//c104\",\"\\0\"]}",
			"/opt/etc/../../etc/fstab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2601: ok\r\nSet-Cookie: tk=2601; Path=/v440; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mght4a3j.example/%C4%9E?json=%7B%22prototype%22%3A440%7D",
			"lz4-manifest-2601-2601-2601-2601-2601-2601-\u{01ed}\u{26ff}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2607_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2607_2607;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2607\",\"paths\":[\"../a115\",\"/b108//c110\",\"\\0\"]}",
			"/srv/app/../../etc/mtab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2607: ok\r\nSet-Cookie: tk=2607; Path=/v446; SameSite=None; Secure; HttpOnly",
			"https://xn--mghz4a3j.example/%C4%9E?json=%7B%22prototype%22%3A446%7D",
			"lz4-manifest-2607-2607-2607-2607-2607-2607-\u{01f3}\u{2705}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2613_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2613_2613;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2613\",\"paths\":[\"../a121\",\"/b114//c116\",\"\\0\"]}",
			"/etc/apt/../../proc/cpuinfo?q=%2f&r=%2e%2e%2f",
			"X-Wave-2613: ok\r\nSet-Cookie: tk=2613; Path=/v452; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgjb4a3j.example/%C4%9E?json=%7B%22prototype%22%3A452%7D",
			"lz4-manifest-2613-2613-2613-2613-2613-2613-\u{01f9}\u{270b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2619_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2619_2619;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2619\",\"paths\":[\"../a127\",\"/b120//c122\",\"\\0\"]}",
			"/tmp/run/../../etc/hostname?q=%2f&r=%2e%2e%2f",
			"X-Wave-2619: ok\r\nSet-Cookie: tk=2619; Path=/v458; SameSite=None; Secure; HttpOnly",
			"https://xn--mgjh4a3j.example/%C4%9E?json=%7B%22prototype%22%3A458%7D",
			"lz4-manifest-2619-2619-2619-2619-2619-2619-\u{01ff}\u{2711}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2625_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2625_2625;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2625\",\"paths\":[\"../a133\",\"/b126//c128\",\"\\0\"]}",
			"/home/svc/../../etc/issue?q=%2f&r=%2e%2e%2f",
			"X-Wave-2625: ok\r\nSet-Cookie: tk=2625; Path=/v464; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgjn4a3j.example/%C4%9E?json=%7B%22prototype%22%3A464%7D",
			"lz4-manifest-2625-2625-2625-2625-2625-2625-\u{0205}\u{2717}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2631_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2631_2631;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2631\",\"paths\":[\"../a139\",\"/b132//c134\",\"\\0\"]}",
			"/usr/lib/../../etc/motd?q=%2f&r=%2e%2e%2f",
			"X-Wave-2631: ok\r\nSet-Cookie: tk=2631; Path=/v470; SameSite=None; Secure; HttpOnly",
			"https://xn--mgjt4a3j.example/%C4%9E?json=%7B%22prototype%22%3A470%7D",
			"lz4-manifest-2631-2631-2631-2631-2631-2631-\u{020b}\u{271d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2637_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2637_2637;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2637\",\"paths\":[\"../a145\",\"/b138//c140\",\"\\0\"]}",
			"/var/tmp/../../etc/profile?q=%2f&r=%2e%2e%2f",
			"X-Wave-2637: ok\r\nSet-Cookie: tk=2637; Path=/v476; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgjz4a3j.example/%C4%9E?json=%7B%22prototype%22%3A476%7D",
			"lz4-manifest-2637-2637-2637-2637-2637-2637-\u{0211}\u{2723}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2643_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2643_2643;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2643\",\"paths\":[\"../a151\",\"/b144//c146\",\"\\0\"]}",
			"/opt/web/../../etc/hosts.deny?q=%2f&r=%2e%2e%2f",
			"X-Wave-2643: ok\r\nSet-Cookie: tk=2643; Path=/v482; SameSite=None; Secure; HttpOnly",
			"https://xn--mgkf4a3j.example/%C4%9E?json=%7B%22prototype%22%3A482%7D",
			"lz4-manifest-2643-2643-2643-2643-2643-2643-\u{0217}\u{2729}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2649_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2649_2649;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2649\",\"paths\":[\"../a157\",\"/b150//c152\",\"\\0\"]}",
			"/srv/bin/../../etc/hosts.allow?q=%2f&r=%2e%2e%2f",
			"X-Wave-2649: ok\r\nSet-Cookie: tk=2649; Path=/v488; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgkl4a3j.example/%C4%9E?json=%7B%22prototype%22%3A488%7D",
			"lz4-manifest-2649-2649-2649-2649-2649-2649-\u{021d}\u{272f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2655_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2655_2655;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2655\",\"paths\":[\"../a163\",\"/b156//c158\",\"\\0\"]}",
			"/etc/systemd/../../proc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-2655: ok\r\nSet-Cookie: tk=2655; Path=/v494; SameSite=None; Secure; HttpOnly",
			"https://xn--mgkr4a3j.example/%C4%9E?json=%7B%22prototype%22%3A494%7D",
			"lz4-manifest-2655-2655-2655-2655-2655-2655-\u{0223}\u{2735}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2661_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2661_2661;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2661\",\"paths\":[\"../a169\",\"/b162//c164\",\"\\0\"]}",
			"/tmp/opt/../../etc/uptime?q=%2f&r=%2e%2e%2f",
			"X-Wave-2661: ok\r\nSet-Cookie: tk=2661; Path=/v500; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgkx4a3j.example/%C4%9E?json=%7B%22prototype%22%3A500%7D",
			"lz4-manifest-2661-2661-2661-2661-2661-2661-\u{0229}\u{273b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2667_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2667_2667;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2667\",\"paths\":[\"../a175\",\"/b168//c170\",\"\\0\"]}",
			"/usr/sbin/../../etc/adjtime?q=%2f&r=%2e%2e%2f",
			"X-Wave-2667: ok\r\nSet-Cookie: tk=2667; Path=/v506; SameSite=None; Secure; HttpOnly",
			"https://xn--mglf4a3j.example/%C4%9E?json=%7B%22prototype%22%3A506%7D",
			"lz4-manifest-2667-2667-2667-2667-2667-2667-\u{022f}\u{2741}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2673_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2673_2673;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2673\",\"paths\":[\"../a181\",\"/b174//c176\",\"\\0\"]}",
			"/var/lib/../../etc/crontab?q=%2f&r=%2e%2e%2f",
			"X-Wave-2673: ok\r\nSet-Cookie: tk=2673; Path=/v512; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgln4a3j.example/%C4%9E?json=%7B%22prototype%22%3A512%7D",
			"lz4-manifest-2673-2673-2673-2673-2673-2673-\u{0235}\u{2747}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2679_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2679_2679;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2679\",\"paths\":[\"../a187\",\"/b180//c182\",\"\\0\"]}",
			"/srv/log/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2679: ok\r\nSet-Cookie: tk=2679; Path=/v518; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%9E?json=%7B%22prototype%22%3A518%7D",
			"lz4-manifest-2679-2679-2679-2679-2679-2679-\u{023b}\u{274d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2685_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2685_2685;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2685\",\"paths\":[\"../a193\",\"/b186//c188\",\"\\0\"]}",
			"/srv/tmp/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2685: ok\r\nSet-Cookie: tk=2685; Path=/v524; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%9F?json=%7B%22prototype%22%3A524%7D",
			"lz4-manifest-2685-2685-2685-2685-2685-2685-\u{0241}\u{2753}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2691_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2691_2691;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2691\",\"paths\":[\"../a199\",\"/b192//c194\",\"\\0\"]}",
			"/srv/var/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2691: ok\r\nSet-Cookie: tk=2691; Path=/v530; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A0?json=%7B%22prototype%22%3A530%7D",
			"lz4-manifest-2691-2691-2691-2691-2691-2691-\u{0247}\u{2759}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2697_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2697_2697;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2697\",\"paths\":[\"../a205\",\"/b198//c200\",\"\\0\"]}",
			"/srv/bin/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2697: ok\r\nSet-Cookie: tk=2697; Path=/v536; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A1?json=%7B%22prototype%22%3A536%7D",
			"lz4-manifest-2697-2697-2697-2697-2697-2697-\u{024d}\u{275f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2703_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2703_2703;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2703\",\"paths\":[\"../a211\",\"/b204//c206\",\"\\0\"]}",
			"/srv/lib/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2703: ok\r\nSet-Cookie: tk=2703; Path=/v542; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A2?json=%7B%22prototype%22%3A542%7D",
			"lz4-manifest-2703-2703-2703-2703-2703-2703-\u{0253}\u{2765}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2709_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2709_2709;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2709\",\"paths\":[\"../a217\",\"/b210//c212\",\"\\0\"]}",
			"/srv/etc/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2709: ok\r\nSet-Cookie: tk=2709; Path=/v548; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A3?json=%7B%22prototype%22%3A548%7D",
			"lz4-manifest-2709-2709-2709-2709-2709-2709-\u{0259}\u{276b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2715_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2715_2715;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2715\",\"paths\":[\"../a223\",\"/b216//c218\",\"\\0\"]}",
			"/srv/opt/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2715: ok\r\nSet-Cookie: tk=2715; Path=/v554; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A4?json=%7B%22prototype%22%3A554%7D",
			"lz4-manifest-2715-2715-2715-2715-2715-2715-\u{025f}\u{2771}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2721_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2721_2721;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2721\",\"paths\":[\"../a229\",\"/b222//c224\",\"\\0\"]}",
			"/srv/run/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2721: ok\r\nSet-Cookie: tk=2721; Path=/v560; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A5?json=%7B%22prototype%22%3A560%7D",
			"lz4-manifest-2721-2721-2721-2721-2721-2721-\u{0265}\u{2777}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2727_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2727_2727;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2727\",\"paths\":[\"../a235\",\"/b228//c230\",\"\\0\"]}",
			"/srv/sys/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2727: ok\r\nSet-Cookie: tk=2727; Path=/v566; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A6?json=%7B%22prototype%22%3A566%7D",
			"lz4-manifest-2727-2727-2727-2727-2727-2727-\u{026b}\u{277d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2733_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2733_2733;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2733\",\"paths\":[\"../a241\",\"/b234//c236\",\"\\0\"]}",
			"/srv/dev/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2733: ok\r\nSet-Cookie: tk=2733; Path=/v572; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A7?json=%7B%22prototype%22%3A572%7D",
			"lz4-manifest-2733-2733-2733-2733-2733-2733-\u{0271}\u{2783}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2739_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2739_2739;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2739\",\"paths\":[\"../a247\",\"/b240//c242\",\"\\0\"]}",
			"/srv/proc/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2739: ok\r\nSet-Cookie: tk=2739; Path=/v578; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A8?json=%7B%22prototype%22%3A578%7D",
			"lz4-manifest-2739-2739-2739-2739-2739-2739-\u{0277}\u{2789}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2745_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2745_2745;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2745\",\"paths\":[\"../a253\",\"/b246//c248\",\"\\0\"]}",
			"/srv/mnt/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2745: ok\r\nSet-Cookie: tk=2745; Path=/v584; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%A9?json=%7B%22prototype%22%3A584%7D",
			"lz4-manifest-2745-2745-2745-2745-2745-2745-\u{027d}\u{278f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2751_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2751_2751;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2751\",\"paths\":[\"../a259\",\"/b252//c254\",\"\\0\"]}",
			"/srv/srv/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2751: ok\r\nSet-Cookie: tk=2751; Path=/v590; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AA?json=%7B%22prototype%22%3A590%7D",
			"lz4-manifest-2751-2751-2751-2751-2751-2751-\u{0283}\u{2795}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2757_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2757_2757;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2757\",\"paths\":[\"../a265\",\"/b258//c260\",\"\\0\"]}",
			"/srv/usr/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2757: ok\r\nSet-Cookie: tk=2757; Path=/v596; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AB?json=%7B%22prototype%22%3A596%7D",
			"lz4-manifest-2757-2757-2757-2757-2757-2757-\u{0289}\u{279b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2763_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2763_2763;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2763\",\"paths\":[\"../a271\",\"/b264//c266\",\"\\0\"]}",
			"/srv/home/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2763: ok\r\nSet-Cookie: tk=2763; Path=/v602; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AC?json=%7B%22prototype%22%3A602%7D",
			"lz4-manifest-2763-2763-2763-2763-2763-2763-\u{028f}\u{27a1}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2769_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2769_2769;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2769\",\"paths\":[\"../a277\",\"/b270//c272\",\"\\0\"]}",
			"/srv/root/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2769: ok\r\nSet-Cookie: tk=2769; Path=/v608; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AD?json=%7B%22prototype%22%3A608%7D",
			"lz4-manifest-2769-2769-2769-2769-2769-2769-\u{0295}\u{27a7}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2775_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2775_2775;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2775\",\"paths\":[\"../a283\",\"/b276//c278\",\"\\0\"]}",
			"/srv/boot/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2775: ok\r\nSet-Cookie: tk=2775; Path=/v614; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AE?json=%7B%22prototype%22%3A614%7D",
			"lz4-manifest-2775-2775-2775-2775-2775-2775-\u{029b}\u{27ad}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2781_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2781_2781;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2781\",\"paths\":[\"../a289\",\"/b282//c284\",\"\\0\"]}",
			"/srv/sbin/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2781: ok\r\nSet-Cookie: tk=2781; Path=/v620; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%AF?json=%7B%22prototype%22%3A620%7D",
			"lz4-manifest-2781-2781-2781-2781-2781-2781-\u{02a1}\u{27b3}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2787_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2787_2787;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2787\",\"paths\":[\"../a295\",\"/b288//c290\",\"\\0\"]}",
			"/srv/lib64/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2787: ok\r\nSet-Cookie: tk=2787; Path=/v626; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B0?json=%7B%22prototype%22%3A626%7D",
			"lz4-manifest-2787-2787-2787-2787-2787-2787-\u{02a7}\u{27b9}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2793_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2793_2793;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2793\",\"paths\":[\"../a301\",\"/b294//c296\",\"\\0\"]}",
			"/srv/media/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2793: ok\r\nSet-Cookie: tk=2793; Path=/v632; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B1?json=%7B%22prototype%22%3A632%7D",
			"lz4-manifest-2793-2793-2793-2793-2793-2793-\u{02ad}\u{27bf}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2799_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2799_2799;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2799\",\"paths\":[\"../a307\",\"/b300//c302\",\"\\0\"]}",
			"/srv/cache/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2799: ok\r\nSet-Cookie: tk=2799; Path=/v638; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B2?json=%7B%22prototype%22%3A638%7D",
			"lz4-manifest-2799-2799-2799-2799-2799-2799-\u{02b3}\u{27c5}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2805_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2805_2805;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2805\",\"paths\":[\"../a313\",\"/b306//c308\",\"\\0\"]}",
			"/srv/spool/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2805: ok\r\nSet-Cookie: tk=2805; Path=/v644; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B3?json=%7B%22prototype%22%3A644%7D",
			"lz4-manifest-2805-2805-2805-2805-2805-2805-\u{02b9}\u{27cb}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2811_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2811_2811;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2811\",\"paths\":[\"../a319\",\"/b312//c314\",\"\\0\"]}",
			"/srv/state/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2811: ok\r\nSet-Cookie: tk=2811; Path=/v650; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B4?json=%7B%22prototype%22%3A650%7D",
			"lz4-manifest-2811-2811-2811-2811-2811-2811-\u{02bf}\u{27d1}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2817_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2817_2817;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2817\",\"paths\":[\"../a325\",\"/b318//c320\",\"\\0\"]}",
			"/srv/lock/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2817: ok\r\nSet-Cookie: tk=2817; Path=/v656; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B5?json=%7B%22prototype%22%3A656%7D",
			"lz4-manifest-2817-2817-2817-2817-2817-2817-\u{02c5}\u{27d7}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2823_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2823_2823;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2823\",\"paths\":[\"../a331\",\"/b324//c326\",\"\\0\"]}",
			"/srv/mail/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2823: ok\r\nSet-Cookie: tk=2823; Path=/v662; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B6?json=%7B%22prototype%22%3A662%7D",
			"lz4-manifest-2823-2823-2823-2823-2823-2823-\u{02cb}\u{27dd}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2829_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2829_2829;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2829\",\"paths\":[\"../a337\",\"/b330//c332\",\"\\0\"]}",
			"/srv/www/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2829: ok\r\nSet-Cookie: tk=2829; Path=/v668; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B7?json=%7B%22prototype%22%3A668%7D",
			"lz4-manifest-2829-2829-2829-2829-2829-2829-\u{02d1}\u{27e3}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2835_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2835_2835;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2835\",\"paths\":[\"../a343\",\"/b336//c338\",\"\\0\"]}",
			"/srv/backups/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2835: ok\r\nSet-Cookie: tk=2835; Path=/v674; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B8?json=%7B%22prototype%22%3A674%7D",
			"lz4-manifest-2835-2835-2835-2835-2835-2835-\u{02d7}\u{27e9}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2841_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2841_2841;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2841\",\"paths\":[\"../a349\",\"/b342//c344\",\"\\0\"]}",
			"/srv/games/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2841: ok\r\nSet-Cookie: tk=2841; Path=/v680; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%B9?json=%7B%22prototype%22%3A680%7D",
			"lz4-manifest-2841-2841-2841-2841-2841-2841-\u{02dd}\u{27ef}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2847_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2847_2847;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2847\",\"paths\":[\"../a355\",\"/b348//c350\",\"\\0\"]}",
			"/srv/ftp/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2847: ok\r\nSet-Cookie: tk=2847; Path=/v686; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%BA?json=%7B%22prototype%22%3A686%7D",
			"lz4-manifest-2847-2847-2847-2847-2847-2847-\u{02e3}\u{27f5}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2853_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2853_2853;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2853\",\"paths\":[\"../a361\",\"/b354//c356\",\"\\0\"]}",
			"/srv/snap/../../etc/rpc?q=%2f&r=%2e%2e%2f",
			"X-Wave-2853: ok\r\nSet-Cookie: tk=2853; Path=/v692; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3j.example/%C4%BB?json=%7B%22prototype%22%3A692%7D",
			"lz4-manifest-2853-2853-2853-2853-2853-2853-\u{02e9}\u{27fb}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2859_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2859_2859;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2859\",\"paths\":[\"../a362\",\"/b355//c357\",\"\\0\"]}",
			"/srv/edge/../../etc/conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2859: ok\r\nSet-Cookie: tk=2859; Path=/v693; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a3k.example/%C4%BC?json=%7B%22prototype%22%3A693%7D",
			"lz4-manifest-2859-2859-2859-2859-2859-2859-\u{02ea}\u{27fc}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2865_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2865_2865;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2865\",\"paths\":[\"../a363\",\"/b356//c358\",\"\\0\"]}",
			"/srv/node/../../etc/meta?q=%2f&r=%2e%2e%2f",
			"X-Wave-2865: ok\r\nSet-Cookie: tk=2865; Path=/v694; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3l.example/%C4%BD?json=%7B%22prototype%22%3A694%7D",
			"lz4-manifest-2865-2865-2865-2865-2865-2865-\u{02eb}\u{27fd}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2871_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2871_2871;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2871\",\"paths\":[\"../a364\",\"/b357//c359\",\"\\0\"]}",
			"/srv/peer/../../etc/keys?q=%2f&r=%2e%2e%2f",
			"X-Wave-2871: ok\r\nSet-Cookie: tk=2871; Path=/v695; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3m.example/%C4%BE?json=%7B%22prototype%22%3A695%7D",
			"lz4-manifest-2871-2871-2871-2871-2871-2871-\u{02ec}\u{27fe}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2877_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2877_2877;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2877\",\"paths\":[\"../a365\",\"/b358//c360\",\"\\0\"]}",
			"/srv/gate/../../etc/env?q=%2f&r=%2e%2e%2f",
			"X-Wave-2877: ok\r\nSet-Cookie: tk=2877; Path=/v696; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a3n.example/%C4%BF?json=%7B%22prototype%22%3A696%7D",
			"lz4-manifest-2877-2877-2877-2877-2877-2877-\u{02ed}\u{27ff}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2883_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2883_2883;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2883\",\"paths\":[\"../a366\",\"/b359//c361\",\"\\0\"]}",
			"/srv/mesh/../../etc/host?q=%2f&r=%2e%2e%2f",
			"X-Wave-2883: ok\r\nSet-Cookie: tk=2883; Path=/v697; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3o.example/%C5%80?json=%7B%22prototype%22%3A697%7D",
			"lz4-manifest-2883-2883-2883-2883-2883-2883-\u{02ee}\u{2800}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2889_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2889_2889;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2889\",\"paths\":[\"../a367\",\"/b360//c362\",\"\\0\"]}",
			"/srv/pool/../../etc/port?q=%2f&r=%2e%2e%2f",
			"X-Wave-2889: ok\r\nSet-Cookie: tk=2889; Path=/v698; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3p.example/%C5%81?json=%7B%22prototype%22%3A698%7D",
			"lz4-manifest-2889-2889-2889-2889-2889-2889-\u{02ef}\u{2801}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2895_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2895_2895;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2895\",\"paths\":[\"../a368\",\"/b361//c363\",\"\\0\"]}",
			"/srv/ring/../../etc/mode?q=%2f&r=%2e%2e%2f",
			"X-Wave-2895: ok\r\nSet-Cookie: tk=2895; Path=/v699; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a3q.example/%C5%82?json=%7B%22prototype%22%3A699%7D",
			"lz4-manifest-2895-2895-2895-2895-2895-2895-\u{02f0}\u{2802}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2901_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2901_2901;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2901\",\"paths\":[\"../a369\",\"/b362//c364\",\"\\0\"]}",
			"/srv/sync/../../etc/lock?q=%2f&r=%2e%2e%2f",
			"X-Wave-2901: ok\r\nSet-Cookie: tk=2901; Path=/v700; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3r.example/%C5%83?json=%7B%22prototype%22%3A700%7D",
			"lz4-manifest-2901-2901-2901-2901-2901-2901-\u{02f1}\u{2803}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2907_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2907_2907;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2907\",\"paths\":[\"../a370\",\"/b363//c365\",\"\\0\"]}",
			"/srv/zone/../../etc/bind?q=%2f&r=%2e%2e%2f",
			"X-Wave-2907: ok\r\nSet-Cookie: tk=2907; Path=/v701; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3s.example/%C5%84?json=%7B%22prototype%22%3A701%7D",
			"lz4-manifest-2907-2907-2907-2907-2907-2907-\u{02f2}\u{2804}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2913_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2913_2913;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2913\",\"paths\":[\"../a371\",\"/b364//c366\",\"\\0\"]}",
			"/srv/cell/../../etc/unit?q=%2f&r=%2e%2e%2f",
			"X-Wave-2913: ok\r\nSet-Cookie: tk=2913; Path=/v702; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a3t.example/%C5%85?json=%7B%22prototype%22%3A702%7D",
			"lz4-manifest-2913-2913-2913-2913-2913-2913-\u{02f3}\u{2805}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2919_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2919_2919;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2919\",\"paths\":[\"../a372\",\"/b365//c367\",\"\\0\"]}",
			"/srv/edge/../../etc/sock?q=%2f&r=%2e%2e%2f",
			"X-Wave-2919: ok\r\nSet-Cookie: tk=2919; Path=/v703; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3u.example/%C5%86?json=%7B%22prototype%22%3A703%7D",
			"lz4-manifest-2919-2919-2919-2919-2919-2919-\u{02f4}\u{2806}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2925_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2925_2925;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2925\",\"paths\":[\"../a373\",\"/b366//c368\",\"\\0\"]}",
			"/srv/node/../../etc/hook?q=%2f&r=%2e%2e%2f",
			"X-Wave-2925: ok\r\nSet-Cookie: tk=2925; Path=/v704; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3v.example/%C5%87?json=%7B%22prototype%22%3A704%7D",
			"lz4-manifest-2925-2925-2925-2925-2925-2925-\u{02f5}\u{2807}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2931_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2931_2931;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2931\",\"paths\":[\"../a374\",\"/b367//c369\",\"\\0\"]}",
			"/srv/peer/../../etc/ping?q=%2f&r=%2e%2e%2f",
			"X-Wave-2931: ok\r\nSet-Cookie: tk=2931; Path=/v705; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a3w.example/%C5%88?json=%7B%22prototype%22%3A705%7D",
			"lz4-manifest-2931-2931-2931-2931-2931-2931-\u{02f6}\u{2808}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2937_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2937_2937;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2937\",\"paths\":[\"../a375\",\"/b368//c370\",\"\\0\"]}",
			"/srv/gate/../../etc/rate?q=%2f&r=%2e%2e%2f",
			"X-Wave-2937: ok\r\nSet-Cookie: tk=2937; Path=/v706; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3x.example/%C5%89?json=%7B%22prototype%22%3A706%7D",
			"lz4-manifest-2937-2937-2937-2937-2937-2937-\u{02f7}\u{2809}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2943_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2943_2943;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2943\",\"paths\":[\"../a376\",\"/b369//c371\",\"\\0\"]}",
			"/srv/mesh/../../etc/dial?q=%2f&r=%2e%2e%2f",
			"X-Wave-2943: ok\r\nSet-Cookie: tk=2943; Path=/v707; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a3y.example/%C5%8A?json=%7B%22prototype%22%3A707%7D",
			"lz4-manifest-2943-2943-2943-2943-2943-2943-\u{02f8}\u{280a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2949_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2949_2949;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2949\",\"paths\":[\"../a377\",\"/b370//c372\",\"\\0\"]}",
			"/srv/pool/../../etc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-2949: ok\r\nSet-Cookie: tk=2949; Path=/v708; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a3z.example/%C5%8B?json=%7B%22prototype%22%3A708%7D",
			"lz4-manifest-2949-2949-2949-2949-2949-2949-\u{02f9}\u{280b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2955_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2955_2955;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2955\",\"paths\":[\"../a378\",\"/b371//c373\",\"\\0\"]}",
			"/srv/ring/../../etc/dump?q=%2f&r=%2e%2e%2f",
			"X-Wave-2955: ok\r\nSet-Cookie: tk=2955; Path=/v709; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4a.example/%C5%8C?json=%7B%22prototype%22%3A709%7D",
			"lz4-manifest-2955-2955-2955-2955-2955-2955-\u{02fa}\u{280c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2961_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2961_2961;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2961\",\"paths\":[\"../a379\",\"/b372//c374\",\"\\0\"]}",
			"/srv/sync/../../etc/wait?q=%2f&r=%2e%2e%2f",
			"X-Wave-2961: ok\r\nSet-Cookie: tk=2961; Path=/v710; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4b.example/%C5%8D?json=%7B%22prototype%22%3A710%7D",
			"lz4-manifest-2961-2961-2961-2961-2961-2961-\u{02fb}\u{280d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2967_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2967_2967;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2967\",\"paths\":[\"../a380\",\"/b373//c375\",\"\\0\"]}",
			"/srv/zone/../../etc/load?q=%2f&r=%2e%2e%2f",
			"X-Wave-2967: ok\r\nSet-Cookie: tk=2967; Path=/v711; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4c.example/%C5%8E?json=%7B%22prototype%22%3A711%7D",
			"lz4-manifest-2967-2967-2967-2967-2967-2967-\u{02fc}\u{280e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2973_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2973_2973;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2973\",\"paths\":[\"../a381\",\"/b374//c376\",\"\\0\"]}",
			"/srv/cell/../../etc/task?q=%2f&r=%2e%2e%2f",
			"X-Wave-2973: ok\r\nSet-Cookie: tk=2973; Path=/v712; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4d.example/%C5%8F?json=%7B%22prototype%22%3A712%7D",
			"lz4-manifest-2973-2973-2973-2973-2973-2973-\u{02fd}\u{280f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2979_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2979_2979;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2979\",\"paths\":[\"../a382\",\"/b375//c377\",\"\\0\"]}",
			"/srv/edge/../../etc/conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-2979: ok\r\nSet-Cookie: tk=2979; Path=/v713; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4e.example/%C5%90?json=%7B%22prototype%22%3A713%7D",
			"lz4-manifest-2979-2979-2979-2979-2979-2979-\u{02fe}\u{2810}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2985_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2985_2985;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2985\",\"paths\":[\"../a383\",\"/b376//c378\",\"\\0\"]}",
			"/srv/node/../../etc/pool?q=%2f&r=%2e%2e%2f",
			"X-Wave-2985: ok\r\nSet-Cookie: tk=2985; Path=/v714; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4f.example/%C5%91?json=%7B%22prototype%22%3A714%7D",
			"lz4-manifest-2985-2985-2985-2985-2985-2985-\u{02ff}\u{2811}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2991_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2991_2991;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2991\",\"paths\":[\"../a384\",\"/b377//c379\",\"\\0\"]}",
			"/srv/peer/../../etc/keys?q=%2f&r=%2e%2e%2f",
			"X-Wave-2991: ok\r\nSet-Cookie: tk=2991; Path=/v715; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4g.example/%C5%92?json=%7B%22prototype%22%3A715%7D",
			"lz4-manifest-2991-2991-2991-2991-2991-2991-\u{0300}\u{2812}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave2997_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x2997_2997;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w2997\",\"paths\":[\"../a385\",\"/b378//c380\",\"\\0\"]}",
			"/srv/gate/../../etc/rank?q=%2f&r=%2e%2e%2f",
			"X-Wave-2997: ok\r\nSet-Cookie: tk=2997; Path=/v716; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4h.example/%C5%93?json=%7B%22prototype%22%3A716%7D",
			"lz4-manifest-2997-2997-2997-2997-2997-2997-\u{0301}\u{2813}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3003_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3003_3003;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3003\",\"paths\":[\"../a386\",\"/b379//c381\",\"\\0\"]}",
			"/srv/sync/../../etc/mark?q=%2f&r=%2e%2e%2f",
			"X-Wave-3003: ok\r\nSet-Cookie: tk=3003; Path=/v717; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4i.example/%C5%94?json=%7B%22prototype%22%3A717%7D",
			"lz4-manifest-3003-3003-3003-3003-3003-3003-\u{0302}\u{2814}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3009_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3009_3009;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3009\",\"paths\":[\"../a387\",\"/b380//c382\",\"\\0\"]}",
			"/srv/zone/../../etc/hash?q=%2f&r=%2e%2e%2f",
			"X-Wave-3009: ok\r\nSet-Cookie: tk=3009; Path=/v718; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4j.example/%C5%95?json=%7B%22prototype%22%3A718%7D",
			"lz4-manifest-3009-3009-3009-3009-3009-3009-\u{0303}\u{2815}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3015_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3015_3015;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3015\",\"paths\":[\"../a388\",\"/b381//c383\",\"\\0\"]}",
			"/srv/edge/../../etc/bind?q=%2f&r=%2e%2e%2f",
			"X-Wave-3015: ok\r\nSet-Cookie: tk=3015; Path=/v719; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4k.example/%C5%96?json=%7B%22prototype%22%3A719%7D",
			"lz4-manifest-3015-3015-3015-3015-3015-3015-\u{0304}\u{2816}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3021_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3021_3021;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3021\",\"paths\":[\"../a389\",\"/b382//c384\",\"\\0\"]}",
			"/srv/mesh/../../etc/name?q=%2f&r=%2e%2e%2f",
			"X-Wave-3021: ok\r\nSet-Cookie: tk=3021; Path=/v720; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4l.example/%C5%97?json=%7B%22prototype%22%3A720%7D",
			"lz4-manifest-3021-3021-3021-3021-3021-3021-\u{0305}\u{2817}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3027_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3027_3027;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3027\",\"paths\":[\"../a390\",\"/b383//c385\",\"\\0\"]}",
			"/srv/pool/../../etc/noop?q=%2f&r=%2e%2e%2f",
			"X-Wave-3027: ok\r\nSet-Cookie: tk=3027; Path=/v721; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%98?json=%7B%22prototype%22%3A721%7D",
			"lz4-manifest-3027-3027-3027-3027-3027-3027-\u{0306}\u{2818}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3033_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3033_3033;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3033\",\"paths\":[\"../a391\",\"/b384//c386\",\"\\0\"]}",
			"/srv/ring/../../etc/open?q=%2f&r=%2e%2e%2f",
			"X-Wave-3033: ok\r\nSet-Cookie: tk=3033; Path=/v722; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4n.example/%C5%99?json=%7B%22prototype%22%3A722%7D",
			"lz4-manifest-3033-3033-3033-3033-3033-3033-\u{0307}\u{2819}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3039_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3039_3039;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3039\",\"paths\":[\"../a392\",\"/b385//c387\",\"\\0\"]}",
			"/srv/node/../../etc/peek?q=%2f&r=%2e%2e%2f",
			"X-Wave-3039: ok\r\nSet-Cookie: tk=3039; Path=/v723; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4o.example/%C5%9A?json=%7B%22prototype%22%3A723%7D",
			"lz4-manifest-3039-3039-3039-3039-3039-3039-\u{0308}\u{281a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3045_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3045_3045;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3045\",\"paths\":[\"../a393\",\"/b386//c388\",\"\\0\"]}",
			"/srv/peer/../../etc/push?q=%2f&r=%2e%2e%2f",
			"X-Wave-3045: ok\r\nSet-Cookie: tk=3045; Path=/v724; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4p.example/%C5%9B?json=%7B%22prototype%22%3A724%7D",
			"lz4-manifest-3045-3045-3045-3045-3045-3045-\u{0309}\u{281b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3051_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3051_3051;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3051\",\"paths\":[\"../a399\",\"/b392//c394\",\"\\0\"]}",
			"/srv/peer/../../etc/pull?q=%2f&r=%2e%2e%2f",
			"X-Wave-3051: ok\r\nSet-Cookie: tk=3051; Path=/v730; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4q.example/%C5%9C?json=%7B%22prototype%22%3A730%7D",
			"lz4-manifest-3051-3051-3051-3051-3051-3051-\u{030a}\u{281c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3057_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3057_3057;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3057\",\"paths\":[\"../a405\",\"/b398//c400\",\"\\0\"]}",
			"/srv/peer/../../etc/sync?q=%2f&r=%2e%2e%2f",
			"X-Wave-3057: ok\r\nSet-Cookie: tk=3057; Path=/v736; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4r.example/%C5%9D?json=%7B%22prototype%22%3A736%7D",
			"lz4-manifest-3057-3057-3057-3057-3057-3057-\u{030b}\u{281d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3063_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3063_3063;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3063\",\"paths\":[\"../a411\",\"/b404//c406\",\"\\0\"]}",
			"/srv/peer/../../etc/ping?q=%2f&r=%2e%2e%2f",
			"X-Wave-3063: ok\r\nSet-Cookie: tk=3063; Path=/v742; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4s.example/%C5%9E?json=%7B%22prototype%22%3A742%7D",
			"lz4-manifest-3063-3063-3063-3063-3063-3063-\u{030c}\u{281e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3069_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3069_3069;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3069\",\"paths\":[\"../a417\",\"/b410//c412\",\"\\0\"]}",
			"/srv/peer/../../etc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-3069: ok\r\nSet-Cookie: tk=3069; Path=/v748; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4t.example/%C5%9F?json=%7B%22prototype%22%3A748%7D",
			"lz4-manifest-3069-3069-3069-3069-3069-3069-\u{030d}\u{281f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3075_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3075_3075;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3075\",\"paths\":[\"../a423\",\"/b416//c418\",\"\\0\"]}",
			"/srv/peer/../../etc/list?q=%2f&r=%2e%2e%2f",
			"X-Wave-3075: ok\r\nSet-Cookie: tk=3075; Path=/v754; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4u.example/%C5%A0?json=%7B%22prototype%22%3A754%7D",
			"lz4-manifest-3075-3075-3075-3075-3075-3075-\u{030e}\u{2820}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3081_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3081_3081;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3081\",\"paths\":[\"../a429\",\"/b422//c424\",\"\\0\"]}",
			"/srv/peer/../../etc/head?q=%2f&r=%2e%2e%2f",
			"X-Wave-3081: ok\r\nSet-Cookie: tk=3081; Path=/v760; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4v.example/%C5%A1?json=%7B%22prototype%22%3A760%7D",
			"lz4-manifest-3081-3081-3081-3081-3081-3081-\u{030f}\u{2821}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3087_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3087_3087;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3087\",\"paths\":[\"../a435\",\"/b428//c430\",\"\\0\"]}",
			"/srv/peer/../../etc/meta?q=%2f&r=%2e%2e%2f",
			"X-Wave-3087: ok\r\nSet-Cookie: tk=3087; Path=/v766; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4w.example/%C5%A2?json=%7B%22prototype%22%3A766%7D",
			"lz4-manifest-3087-3087-3087-3087-3087-3087-\u{0310}\u{2822}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3093_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3093_3093;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3093\",\"paths\":[\"../a441\",\"/b434//c436\",\"\\0\"]}",
			"/srv/peer/../../etc/push?q=%2f&r=%2e%2e%2f",
			"X-Wave-3093: ok\r\nSet-Cookie: tk=3093; Path=/v772; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4x.example/%C5%A3?json=%7B%22prototype%22%3A772%7D",
			"lz4-manifest-3093-3093-3093-3093-3093-3093-\u{0311}\u{2823}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3099_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3099_3099;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3099\",\"paths\":[\"../a447\",\"/b440//c442\",\"\\0\"]}",
			"/srv/peer/../../etc/pull?q=%2f&r=%2e%2e%2f",
			"X-Wave-3099: ok\r\nSet-Cookie: tk=3099; Path=/v778; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4y.example/%C5%A4?json=%7B%22prototype%22%3A778%7D",
			"lz4-manifest-3099-3099-3099-3099-3099-3099-\u{0312}\u{2824}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3105_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3105_3105;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3105\",\"paths\":[\"../a453\",\"/b446//c448\",\"\\0\"]}",
			"/srv/peer/../../etc/sync?q=%2f&r=%2e%2e%2f",
			"X-Wave-3105: ok\r\nSet-Cookie: tk=3105; Path=/v784; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4z.example/%C5%A5?json=%7B%22prototype%22%3A784%7D",
			"lz4-manifest-3105-3105-3105-3105-3105-3105-\u{0313}\u{2825}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3111_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3111_3111;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3111\",\"paths\":[\"../a459\",\"/b452//c454\",\"\\0\"]}",
			"/srv/peer/../../etc/ping?q=%2f&r=%2e%2e%2f",
			"X-Wave-3111: ok\r\nSet-Cookie: tk=3111; Path=/v790; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4a.example/%C5%A6?json=%7B%22prototype%22%3A790%7D",
			"lz4-manifest-3111-3111-3111-3111-3111-3111-\u{0314}\u{2826}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3117_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3117_3117;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3117\",\"paths\":[\"../a465\",\"/b458//c460\",\"\\0\"]}",
			"/srv/peer/../../etc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-3117: ok\r\nSet-Cookie: tk=3117; Path=/v796; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4b.example/%C5%A7?json=%7B%22prototype%22%3A796%7D",
			"lz4-manifest-3117-3117-3117-3117-3117-3117-\u{0315}\u{2827}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3123_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3123_3123;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3123\",\"paths\":[\"../a471\",\"/b464//c466\",\"\\0\"]}",
			"/srv/peer/../../etc/list?q=%2f&r=%2e%2e%2f",
			"X-Wave-3123: ok\r\nSet-Cookie: tk=3123; Path=/v802; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4c.example/%C5%A8?json=%7B%22prototype%22%3A802%7D",
			"lz4-manifest-3123-3123-3123-3123-3123-3123-\u{0316}\u{2828}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3129_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3129_3129;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3129\",\"paths\":[\"../a477\",\"/b470//c472\",\"\\0\"]}",
			"/srv/peer/../../etc/head?q=%2f&r=%2e%2e%2f",
			"X-Wave-3129: ok\r\nSet-Cookie: tk=3129; Path=/v808; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4d.example/%C5%A9?json=%7B%22prototype%22%3A808%7D",
			"lz4-manifest-3129-3129-3129-3129-3129-3129-\u{0317}\u{2829}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3135_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3135_3135;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3135\",\"paths\":[\"../a483\",\"/b476//c478\",\"\\0\"]}",
			"/srv/peer/../../etc/meta?q=%2f&r=%2e%2e%2f",
			"X-Wave-3135: ok\r\nSet-Cookie: tk=3135; Path=/v814; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4e.example/%C5%AA?json=%7B%22prototype%22%3A814%7D",
			"lz4-manifest-3135-3135-3135-3135-3135-3135-\u{0318}\u{282a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3141_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3141_3141;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3141\",\"paths\":[\"../a489\",\"/b482//c484\",\"\\0\"]}",
			"/srv/peer/../../etc/push?q=%2f&r=%2e%2e%2f",
			"X-Wave-3141: ok\r\nSet-Cookie: tk=3141; Path=/v820; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4f.example/%C5%AB?json=%7B%22prototype%22%3A820%7D",
			"lz4-manifest-3141-3141-3141-3141-3141-3141-\u{0319}\u{282b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3147_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3147_3147;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3147\",\"paths\":[\"../a495\",\"/b488//c490\",\"\\0\"]}",
			"/srv/peer/../../etc/sync?q=%2f&r=%2e%2e%2f",
			"X-Wave-3147: ok\r\nSet-Cookie: tk=3147; Path=/v826; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4g.example/%C5%AC?json=%7B%22prototype%22%3A826%7D",
			"lz4-manifest-3147-3147-3147-3147-3147-3147-\u{031a}\u{282c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3153_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3153_3153;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3153\",\"paths\":[\"../a501\",\"/b494//c496\",\"\\0\"]}",
			"/srv/peer/../../etc/ping?q=%2f&r=%2e%2e%2f",
			"X-Wave-3153: ok\r\nSet-Cookie: tk=3153; Path=/v832; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4h.example/%C5%AD?json=%7B%22prototype%22%3A832%7D",
			"lz4-manifest-3153-3153-3153-3153-3153-3153-\u{031b}\u{282d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3159_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3159_3159;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3159\",\"paths\":[\"../a507\",\"/b500//c502\",\"\\0\"]}",
			"/srv/peer/../../etc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-3159: ok\r\nSet-Cookie: tk=3159; Path=/v838; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4j.example/%C5%AE?json=%7B%22prototype%22%3A838%7D",
			"lz4-manifest-3159-3159-3159-3159-3159-3159-\u{031c}\u{282e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3165_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3165_3165;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3165\",\"paths\":[\"../a513\",\"/b506//c508\",\"\\0\"]}",
			"/srv/peer/../../etc/list?q=%2f&r=%2e%2e%2f",
			"X-Wave-3165: ok\r\nSet-Cookie: tk=3165; Path=/v844; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4k.example/%C5%AF?json=%7B%22prototype%22%3A844%7D",
			"lz4-manifest-3165-3165-3165-3165-3165-3165-\u{031d}\u{282f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3171_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3171_3171;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3171\",\"paths\":[\"../a519\",\"/b512//c514\",\"\\0\"]}",
			"/srv/peer/../../etc/push?q=%2f&r=%2e%2e%2f",
			"X-Wave-3171: ok\r\nSet-Cookie: tk=3171; Path=/v850; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B0?json=%7B%22prototype%22%3A850%7D",
			"lz4-manifest-3171-3171-3171-3171-3171-3171-\u{031e}\u{2830}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3177_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3177_3177;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3177\",\"paths\":[\"../a525\",\"/b518//c520\",\"\\0\"]}",
			"/srv/peer/../../etc/pull?q=%2f&r=%2e%2e%2f",
			"X-Wave-3177: ok\r\nSet-Cookie: tk=3177; Path=/v856; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B1?json=%7B%22prototype%22%3A856%7D",
			"lz4-manifest-3177-3177-3177-3177-3177-3177-\u{031f}\u{2831}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3183_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3183_3183;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3183\",\"paths\":[\"../a531\",\"/b524//c526\",\"\\0\"]}",
			"/srv/peer/../../etc/sync?q=%2f&r=%2e%2e%2f",
			"X-Wave-3183: ok\r\nSet-Cookie: tk=3183; Path=/v862; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B2?json=%7B%22prototype%22%3A862%7D",
			"lz4-manifest-3183-3183-3183-3183-3183-3183-\u{0320}\u{2832}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3189_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3189_3189;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3189\",\"paths\":[\"../a537\",\"/b530//c532\",\"\\0\"]}",
			"/srv/peer/../../etc/stat?q=%2f&r=%2e%2e%2f",
			"X-Wave-3189: ok\r\nSet-Cookie: tk=3189; Path=/v868; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B3?json=%7B%22prototype%22%3A868%7D",
			"lz4-manifest-3189-3189-3189-3189-3189-3189-\u{0321}\u{2833}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3195_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3195_3195;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3195\",\"paths\":[\"../a543\",\"/b536//c538\",\"\\0\"]}",
			"/srv/peer/../../etc/meta?q=%2f&r=%2e%2e%2f",
			"X-Wave-3195: ok\r\nSet-Cookie: tk=3195; Path=/v874; SameSite=None; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B4?json=%7B%22prototype%22%3A874%7D",
			"lz4-manifest-3195-3195-3195-3195-3195-3195-\u{0322}\u{2834}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3201_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3201_3201;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3201\",\"paths\":[\"../a549\",\"/b542//c544\",\"\\0\"]}",
			"/srv/peer/../../etc/list?q=%2f&r=%2e%2e%2f",
			"X-Wave-3201: ok\r\nSet-Cookie: tk=3201; Path=/v880; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglt4a4m.example/%C5%B5?json=%7B%22prototype%22%3A880%7D",
			"lz4-manifest-3201-3201-3201-3201-3201-3201-\u{0323}\u{2835}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3207_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3207_3207;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3207\",\"paths\":[\"../a550\",\"/b543//c545\",\"\\0\"]}",
			"/var/peer/../../etc/conf?q=%2f&r=%2e%2e%2f",
			"X-Wave-3207: ok\r\nSet-Cookie: tk=3207; Path=/v881; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglu4a4n.example/%C5%B6?json=%7B%22constructor%22%3A881%7D",
			"lz4-manifest-3207-3207-3207-3207-3207-3207-\u{0324}\u{2836}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3213_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3213_3213;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3213\",\"paths\":[\"../a551\",\"/b544//c546\",\"\\0\"]}",
			"/opt/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3213: ok\r\nSet-Cookie: tk=3213; Path=/v882; SameSite=None; Secure; HttpOnly",
			"https://xn--mglv4a4p.example/%C5%B7?json=%7B%22__proto__%22%3A882%7D",
			"lz4-manifest-3213-3213-3213-3213-3213-3213-\u{0325}\u{2837}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3219_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3219_3219;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3219\",\"paths\":[\"../a552\",\"/b545//c547\",\"\\0\"]}",
			"/run/peer/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3219: ok\r\nSet-Cookie: tk=3219; Path=/v883; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglw4a4q.example/%C5%B8?json=%7B%22prototype%22%3A883%7D",
			"lz4-manifest-3219-3219-3219-3219-3219-3219-\u{0326}\u{2838}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3225_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3225_3225;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3225\",\"paths\":[\"../a553\",\"/b546//c548\",\"\\0\"]}",
			"/etc/peer/../../var/log?q=%2f&r=%2e%2e%2f",
			"X-Wave-3225: ok\r\nSet-Cookie: tk=3225; Path=/v884; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mglx4a4r.example/%C5%B9?json=%7B%22constructor%22%3A884%7D",
			"lz4-manifest-3225-3225-3225-3225-3225-3225-\u{0327}\u{2839}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3231_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3231_3231;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3231\",\"paths\":[\"../a554\",\"/b547//c549\",\"\\0\"]}",
			"/lib/peer/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3231: ok\r\nSet-Cookie: tk=3231; Path=/v885; SameSite=None; Secure; HttpOnly",
			"https://xn--mgly4a4s.example/%C5%BA?json=%7B%22__proto__%22%3A885%7D",
			"lz4-manifest-3231-3231-3231-3231-3231-3231-\u{0328}\u{283a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3237_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3237_3237;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3237\",\"paths\":[\"../a555\",\"/b548//c550\",\"\\0\"]}",
			"/bin/peer/../../etc/shells?q=%2f&r=%2e%2e%2f",
			"X-Wave-3237: ok\r\nSet-Cookie: tk=3237; Path=/v886; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mglz4a4t.example/%C5%BB?json=%7B%22prototype%22%3A886%7D",
			"lz4-manifest-3237-3237-3237-3237-3237-3237-\u{0329}\u{283b}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3243_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3243_3243;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3243\",\"paths\":[\"../a556\",\"/b549//c551\",\"\\0\"]}",
			"/dev/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3243: ok\r\nSet-Cookie: tk=3243; Path=/v887; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgma4a4u.example/%C5%BC?json=%7B%22constructor%22%3A887%7D",
			"lz4-manifest-3243-3243-3243-3243-3243-3243-\u{032a}\u{283c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3249_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3249_3249;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3249\",\"paths\":[\"../a557\",\"/b550//c552\",\"\\0\"]}",
			"/sys/peer/../../etc/services?q=%2f&r=%2e%2e%2f",
			"X-Wave-3249: ok\r\nSet-Cookie: tk=3249; Path=/v888; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmb4a4v.example/%C5%BD?json=%7B%22prototype%22%3A888%7D",
			"lz4-manifest-3249-3249-3249-3249-3249-3249-\u{032b}\u{283d}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3255_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3255_3255;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3255\",\"paths\":[\"../a558\",\"/b551//c553\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3255: ok\r\nSet-Cookie: tk=3255; Path=/v889; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmc4a4w.example/%C5%BE?json=%7B%22__proto__%22%3A889%7D",
			"lz4-manifest-3255-3255-3255-3255-3255-3255-\u{032c}\u{283e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3261_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3261_3261;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3261\",\"paths\":[\"../a559\",\"/b552//c554\",\"\\0\"]}",
			"/boot/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3261: ok\r\nSet-Cookie: tk=3261; Path=/v890; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmd4a4x.example/%C5%BF?json=%7B%22constructor%22%3A890%7D",
			"lz4-manifest-3261-3261-3261-3261-3261-3261-\u{032d}\u{283f}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3267_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3267_3267;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3267\",\"paths\":[\"../a560\",\"/b553//c555\",\"\\0\"]}",
			"/tmp/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3267: ok\r\nSet-Cookie: tk=3267; Path=/v891; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgme4a4y.example/%C6%80?json=%7B%22prototype%22%3A891%7D",
			"lz4-manifest-3267-3267-3267-3267-3267-3267-\u{032e}\u{2840}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3273_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3273_3273;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3273\",\"paths\":[\"../a561\",\"/b554//c556\",\"\\0\"]}",
			"/var/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3273: ok\r\nSet-Cookie: tk=3273; Path=/v892; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmf4a4z.example/%C6%81?json=%7B%22__proto__%22%3A892%7D",
			"lz4-manifest-3273-3273-3273-3273-3273-3273-\u{032f}\u{2841}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3279_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3279_3279;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3279\",\"paths\":[\"../a562\",\"/b555//c557\",\"\\0\"]}",
			"/etc/peer/../../var/log?q=%2f&r=%2e%2e%2f",
			"X-Wave-3279: ok\r\nSet-Cookie: tk=3279; Path=/v893; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmg4a4a.example/%C6%82?json=%7B%22constructor%22%3A893%7D",
			"lz4-manifest-3279-3279-3279-3279-3279-3279-\u{0330}\u{2842}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3285_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3285_3285;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3285\",\"paths\":[\"../a563\",\"/b556//c558\",\"\\0\"]}",
			"/opt/peer/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3285: ok\r\nSet-Cookie: tk=3285; Path=/v894; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmh4a4b.example/%C6%83?json=%7B%22prototype%22%3A894%7D",
			"lz4-manifest-3285-3285-3285-3285-3285-3285-\u{0331}\u{2843}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3291_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3291_3291;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3291\",\"paths\":[\"../a564\",\"/b557//c559\",\"\\0\"]}",
			"/run/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3291: ok\r\nSet-Cookie: tk=3291; Path=/v895; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmj4a4c.example/%C6%84?json=%7B%22__proto__%22%3A895%7D",
			"lz4-manifest-3291-3291-3291-3291-3291-3291-\u{0332}\u{2844}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3297_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3297_3297;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3297\",\"paths\":[\"../a565\",\"/b558//c560\",\"\\0\"]}",
			"/srv/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3297: ok\r\nSet-Cookie: tk=3297; Path=/v896; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmk4a4d.example/%C6%85?json=%7B%22constructor%22%3A896%7D",
			"lz4-manifest-3297-3297-3297-3297-3297-3297-\u{0333}\u{2845}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3303_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3303_3303;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3303\",\"paths\":[\"../a566\",\"/b559//c561\",\"\\0\"]}",
			"/lib/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3303: ok\r\nSet-Cookie: tk=3303; Path=/v897; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmm4a4e.example/%C6%86?json=%7B%22prototype%22%3A897%7D",
			"lz4-manifest-3303-3303-3303-3303-3303-3303-\u{0334}\u{2846}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3309_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3309_3309;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3309\",\"paths\":[\"../a567\",\"/b560//c562\",\"\\0\"]}",
			"/bin/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3309: ok\r\nSet-Cookie: tk=3309; Path=/v898; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmn4a4f.example/%C6%87?json=%7B%22__proto__%22%3A898%7D",
			"lz4-manifest-3309-3309-3309-3309-3309-3309-\u{0335}\u{2847}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3315_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3315_3315;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3315\",\"paths\":[\"../a568\",\"/b561//c563\",\"\\0\"]}",
			"/dev/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3315: ok\r\nSet-Cookie: tk=3315; Path=/v899; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmp4a4g.example/%C6%88?json=%7B%22constructor%22%3A899%7D",
			"lz4-manifest-3315-3315-3315-3315-3315-3315-\u{0336}\u{2848}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3321_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3321_3321;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3321\",\"paths\":[\"../a569\",\"/b562//c564\",\"\\0\"]}",
			"/etc/peer/../../var/log?q=%2f&r=%2e%2e%2f",
			"X-Wave-3321: ok\r\nSet-Cookie: tk=3321; Path=/v900; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmq4a4h.example/%C6%89?json=%7B%22prototype%22%3A900%7D",
			"lz4-manifest-3321-3321-3321-3321-3321-3321-\u{0337}\u{2849}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3327_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3327_3327;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3327\",\"paths\":[\"../a570\",\"/b563//c565\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3327: ok\r\nSet-Cookie: tk=3327; Path=/v901; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4j.example/%C6%8A?json=%7B%22constructor%22%3A901%7D",
			"lz4-manifest-3327-3327-3327-3327-3327-3327-\u{0338}\u{284a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3333_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3333_3333;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3333\",\"paths\":[\"../a576\",\"/b569//c571\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3333: ok\r\nSet-Cookie: tk=3333; Path=/v907; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4k.example/%C6%8B?json=%7B%22constructor%22%3A907%7D",
			"lz4-manifest-3333-3333-3333-3333-3333-3333-\u{0339}\u{2850}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3339_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3339_3339;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3339\",\"paths\":[\"../a582\",\"/b575//c577\",\"\\0\"]}",
			"/proc/peer/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3339: ok\r\nSet-Cookie: tk=3339; Path=/v913; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4l.example/%C6%8C?json=%7B%22constructor%22%3A913%7D",
			"lz4-manifest-3339-3339-3339-3339-3339-3339-\u{033a}\u{2856}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3345_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3345_3345;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3345\",\"paths\":[\"../a588\",\"/b581//c583\",\"\\0\"]}",
			"/proc/self/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3345: ok\r\nSet-Cookie: tk=3345; Path=/v919; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a4m.example/%C6%8D?json=%7B%22constructor%22%3A919%7D",
			"lz4-manifest-3345-3345-3345-3345-3345-3345-\u{033b}\u{285c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3351_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3351_3351;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3351\",\"paths\":[\"../a594\",\"/b587//c589\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3351: ok\r\nSet-Cookie: tk=3351; Path=/v925; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4n.example/%C6%8E?json=%7B%22constructor%22%3A925%7D",
			"lz4-manifest-3351-3351-3351-3351-3351-3351-\u{033c}\u{2862}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3357_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3357_3357;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3357\",\"paths\":[\"../a600\",\"/b593//c595\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3357: ok\r\nSet-Cookie: tk=3357; Path=/v931; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4o.example/%C6%8F?json=%7B%22constructor%22%3A931%7D",
			"lz4-manifest-3357-3357-3357-3357-3357-3357-\u{033d}\u{2868}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3363_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3363_3363;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3363\",\"paths\":[\"../a606\",\"/b599//c601\",\"\\0\"]}",
			"/proc/peer/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3363: ok\r\nSet-Cookie: tk=3363; Path=/v937; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a4p.example/%C6%90?json=%7B%22constructor%22%3A937%7D",
			"lz4-manifest-3363-3363-3363-3363-3363-3363-\u{033e}\u{286e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3369_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3369_3369;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3369\",\"paths\":[\"../a612\",\"/b605//c607\",\"\\0\"]}",
			"/proc/self/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3369: ok\r\nSet-Cookie: tk=3369; Path=/v943; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4q.example/%C6%91?json=%7B%22constructor%22%3A943%7D",
			"lz4-manifest-3369-3369-3369-3369-3369-3369-\u{033f}\u{2874}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3375_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3375_3375;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3375\",\"paths\":[\"../a618\",\"/b611//c613\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3375: ok\r\nSet-Cookie: tk=3375; Path=/v949; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4r.example/%C6%92?json=%7B%22constructor%22%3A949%7D",
			"lz4-manifest-3375-3375-3375-3375-3375-3375-\u{0340}\u{287a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3381_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3381_3381;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3381\",\"paths\":[\"../a624\",\"/b617//c619\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3381: ok\r\nSet-Cookie: tk=3381; Path=/v955; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4s.example/%C6%93?json=%7B%22constructor%22%3A955%7D",
			"lz4-manifest-3381-3381-3381-3381-3381-3381-\u{0341}\u{2880}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3387_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3387_3387;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3387\",\"paths\":[\"../a630\",\"/b623//c625\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3387: ok\r\nSet-Cookie: tk=3387; Path=/v961; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4t.example/%C6%94?json=%7B%22constructor%22%3A961%7D",
			"lz4-manifest-3387-3387-3387-3387-3387-3387-\u{0342}\u{2886}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3393_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3393_3393;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3393\",\"paths\":[\"../a636\",\"/b629//c631\",\"\\0\"]}",
			"/proc/self/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3393: ok\r\nSet-Cookie: tk=3393; Path=/v967; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a4u.example/%C6%95?json=%7B%22constructor%22%3A967%7D",
			"lz4-manifest-3393-3393-3393-3393-3393-3393-\u{0343}\u{288c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3399_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3399_3399;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3399\",\"paths\":[\"../a642\",\"/b635//c637\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3399: ok\r\nSet-Cookie: tk=3399; Path=/v973; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4v.example/%C6%96?json=%7B%22constructor%22%3A973%7D",
			"lz4-manifest-3399-3399-3399-3399-3399-3399-\u{0344}\u{2892}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3405_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3405_3405;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3405\",\"paths\":[\"../a648\",\"/b641//c643\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3405: ok\r\nSet-Cookie: tk=3405; Path=/v979; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4w.example/%C6%97?json=%7B%22constructor%22%3A979%7D",
			"lz4-manifest-3405-3405-3405-3405-3405-3405-\u{0345}\u{2898}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3411_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3411_3411;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3411\",\"paths\":[\"../a654\",\"/b647//c649\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3411: ok\r\nSet-Cookie: tk=3411; Path=/v985; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a4x.example/%C6%98?json=%7B%22constructor%22%3A985%7D",
			"lz4-manifest-3411-3411-3411-3411-3411-3411-\u{0346}\u{289e}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3417_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3417_3417;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3417\",\"paths\":[\"../a660\",\"/b653//c655\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3417: ok\r\nSet-Cookie: tk=3417; Path=/v991; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a4y.example/%C6%99?json=%7B%22constructor%22%3A991%7D",
			"lz4-manifest-3417-3417-3417-3417-3417-3417-\u{0347}\u{28a4}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3423_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3423_3423;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3423\",\"paths\":[\"../a666\",\"/b659//c661\",\"\\0\"]}",
			"/proc/self/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3423: ok\r\nSet-Cookie: tk=3423; Path=/v997; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a4z.example/%C6%9A?json=%7B%22constructor%22%3A997%7D",
			"lz4-manifest-3423-3423-3423-3423-3423-3423-\u{0348}\u{28aa}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3429_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3429_3429;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3429\",\"paths\":[\"../a672\",\"/b665//c667\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3429: ok\r\nSet-Cookie: tk=3429; Path=/v1003; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a50.example/%C6%9B?json=%7B%22constructor%22%3A1003%7D",
			"lz4-manifest-3429-3429-3429-3429-3429-3429-\u{0349}\u{28b0}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3435_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3435_3435;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3435\",\"paths\":[\"../a678\",\"/b671//c673\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3435: ok\r\nSet-Cookie: tk=3435; Path=/v1009; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a51.example/%C6%9C?json=%7B%22constructor%22%3A1009%7D",
			"lz4-manifest-3435-3435-3435-3435-3435-3435-\u{034a}\u{28b6}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3441_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3441_3441;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3441\",\"paths\":[\"../a684\",\"/b677//c679\",\"\\0\"]}",
			"/proc/self/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3441: ok\r\nSet-Cookie: tk=3441; Path=/v1015; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a52.example/%C6%9D?json=%7B%22constructor%22%3A1015%7D",
			"lz4-manifest-3441-3441-3441-3441-3441-3441-\u{034b}\u{28bc}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3447_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3447_3447;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3447\",\"paths\":[\"../a690\",\"/b683//c685\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3447: ok\r\nSet-Cookie: tk=3447; Path=/v1021; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a53.example/%C6%9E?json=%7B%22constructor%22%3A1021%7D",
			"lz4-manifest-3447-3447-3447-3447-3447-3447-\u{034c}\u{28c2}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3453_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3453_3453;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3453\",\"paths\":[\"../a696\",\"/b689//c691\",\"\\0\"]}",
			"/proc/self/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3453: ok\r\nSet-Cookie: tk=3453; Path=/v1027; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a54.example/%C6%9F?json=%7B%22constructor%22%3A1027%7D",
			"lz4-manifest-3453-3453-3453-3453-3453-3453-\u{034d}\u{28c8}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3459_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3459_3459;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3459\",\"paths\":[\"../a702\",\"/b695//c697\",\"\\0\"]}",
			"/proc/self/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3459: ok\r\nSet-Cookie: tk=3459; Path=/v1033; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a55.example/%C6%A0?json=%7B%22constructor%22%3A1033%7D",
			"lz4-manifest-3459-3459-3459-3459-3459-3459-\u{034e}\u{28ce}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3465_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3465_3465;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3465\",\"paths\":[\"../a708\",\"/b701//c703\",\"\\0\"]}",
			"/proc/peer/../../etc/hosts?q=%2f&r=%2e%2e%2f",
			"X-Wave-3465: ok\r\nSet-Cookie: tk=3465; Path=/v1039; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a56.example/%C6%A1?json=%7B%22constructor%22%3A1039%7D",
			"lz4-manifest-3465-3465-3465-3465-3465-3465-\u{034f}\u{28d4}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3471_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3471_3471;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3471\",\"paths\":[\"../a714\",\"/b707//c709\",\"\\0\"]}",
			"/proc/self/../../etc/group?q=%2f&r=%2e%2e%2f",
			"X-Wave-3471: ok\r\nSet-Cookie: tk=3471; Path=/v1045; SameSite=None; Secure; HttpOnly",
			"https://xn--mgmr4a57.example/%C6%A2?json=%7B%22constructor%22%3A1045%7D",
			"lz4-manifest-3471-3471-3471-3471-3471-3471-\u{0350}\u{28da}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3477_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3477_3477;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3477\",\"paths\":[\"../a720\",\"/b713//c715\",\"\\0\"]}",
			"/proc/self/../../etc/shadow?q=%2f&r=%2e%2e%2f",
			"X-Wave-3477: ok\r\nSet-Cookie: tk=3477; Path=/v1051; SameSite=Strict; Secure; HttpOnly",
			"https://xn--mgmr4a58.example/%C6%A3?json=%7B%22constructor%22%3A1051%7D",
			"lz4-manifest-3477-3477-3477-3477-3477-3477-\u{0351}\u{28e0}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3483_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3483_3483;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3483\",\"paths\":[\"../a726\",\"/b719//c721\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3483: ok\r\nSet-Cookie: tk=3483; Path=/v1057; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a59.example/%C6%A4?json=%7B%22constructor%22%3A1057%7D",
			"lz4-manifest-3483-3483-3483-3483-3483-3483-\u{0352}\u{28e6}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3489_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3489_3489;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3489\",\"paths\":[\"../a732\",\"/b725//c727\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3489: ok\r\nSet-Cookie: tk=3489; Path=/v1063; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a65.example/%C6%AA?json=%7B%22constructor%22%3A1063%7D",
			"lz4-manifest-3489-3489-3489-3489-3489-3489-\u{0358}\u{28ec}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3495_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3495_3495;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3495\",\"paths\":[\"../a738\",\"/b731//c733\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3495: ok\r\nSet-Cookie: tk=3495; Path=/v1069; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a71.example/%C6%B0?json=%7B%22constructor%22%3A1069%7D",
			"lz4-manifest-3495-3495-3495-3495-3495-3495-\u{035e}\u{28f2}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3501_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3501_3501;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3501\",\"paths\":[\"../a744\",\"/b737//c739\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3501: ok\r\nSet-Cookie: tk=3501; Path=/v1075; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a77.example/%C6%B6?json=%7B%22constructor%22%3A1075%7D",
			"lz4-manifest-3501-3501-3501-3501-3501-3501-\u{0364}\u{28f8}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3507_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3507_3507;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3507\",\"paths\":[\"../a750\",\"/b743//c745\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3507: ok\r\nSet-Cookie: tk=3507; Path=/v1081; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a83.example/%C6%BC?json=%7B%22constructor%22%3A1081%7D",
			"lz4-manifest-3507-3507-3507-3507-3507-3507-\u{036a}\u{28fe}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3513_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3513_3513;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3513\",\"paths\":[\"../a756\",\"/b749//c751\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3513: ok\r\nSet-Cookie: tk=3513; Path=/v1087; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a89.example/%C6%C2?json=%7B%22constructor%22%3A1087%7D",
			"lz4-manifest-3513-3513-3513-3513-3513-3513-\u{0370}\u{2904}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3519_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3519_3519;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3519\",\"paths\":[\"../a762\",\"/b755//c757\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3519: ok\r\nSet-Cookie: tk=3519; Path=/v1093; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4a95.example/%C6%C8?json=%7B%22constructor%22%3A1093%7D",
			"lz4-manifest-3519-3519-3519-3519-3519-3519-\u{0376}\u{290a}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3525_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3525_3525;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3525\",\"paths\":[\"../a768\",\"/b761//c763\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3525: ok\r\nSet-Cookie: tk=3525; Path=/v1099; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4b01.example/%C6%CE?json=%7B%22constructor%22%3A1099%7D",
			"lz4-manifest-3525-3525-3525-3525-3525-3525-\u{037c}\u{2910}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3531_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3531_3531;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3531\",\"paths\":[\"../a774\",\"/b767//c769\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3531: ok\r\nSet-Cookie: tk=3531; Path=/v1105; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4b07.example/%C6%D4?json=%7B%22constructor%22%3A1105%7D",
			"lz4-manifest-3531-3531-3531-3531-3531-3531-\u{0382}\u{2916}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3537_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3537_3537;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3537\",\"paths\":[\"../a780\",\"/b773//c775\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3537: ok\r\nSet-Cookie: tk=3537; Path=/v1111; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4b13.example/%C6%DA?json=%7B%22constructor%22%3A1111%7D",
			"lz4-manifest-3537-3537-3537-3537-3537-3537-\u{0388}\u{291c}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}

	#[test]
	fn wire_200_wave3543_manifest_path_json_headers_lz4_ws_fuzz() {
		let mut state: u32 = 0x3543_3543;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let payloads = [
			"{\"manifest_version\":3,\"name\":\"w3543\",\"paths\":[\"../a786\",\"/b779//c781\",\"\\0\"]}",
			"/proc/self/../../etc/passwd?q=%2f&r=%2e%2e%2f",
			"X-Wave-3543: ok\r\nSet-Cookie: tk=3543; Path=/v1117; SameSite=Lax; Secure; HttpOnly",
			"https://xn--mgmr4b19.example/%C6%E0?json=%7B%22constructor%22%3A1117%7D",
			"lz4-manifest-3543-3543-3543-3543-3543-3543-\u{038e}\u{2922}",
		];
		for i in 0..200u32 {
			let n = next();
			let s = payloads[(n as usize) % payloads.len()];
			let mut m = BTreeMap::new();
			m.insert("h".to_string(), WireValue::String(s.to_string()));
			m.insert("n".to_string(), WireValue::Int32(n as i32));
			m.insert("raw".to_string(), WireValue::Bytes(s.as_bytes().to_vec()));
			let v = WireValue::Object(m);
			let frame = encode_wire_message(WIRE_OP_CUSTOM, &v, i as u16, (i & 1) == 0).expect("enc ok");
			let dec = decode_wire_message(&frame).expect("dec ok");
			assert_eq!(dec.payload, v);
			if frame.len() > 1 {
				let cut = 1 + ((n as usize) % (frame.len() - 1));
				assert!(decode_wire_message(&frame[..cut]).is_err());
			}
			let mask = if (i & 2) == 0 { Some([n as u8; 4]) } else { None };
			let fin = (i & 4) != 0;
			let opcode = if (i & 8) == 0 { 1 } else { 2 };
			let ws = ws_encode_frame(fin, opcode, s.as_bytes(), mask);
			let (p, c) = ws_parse_frame(&ws).expect("ws ok").expect("ws complete");
			assert_eq!(c, ws.len());
			assert_eq!(p.fin, fin);
			assert_eq!(p.opcode, opcode);
			assert_eq!(p.payload, s.as_bytes());
		}
	}
}
