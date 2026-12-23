//! STomp WireProtocol v1 (`SW\x01`) binary decoder and RGBA8 PNG encoder.
//!
//! Matches `src/vdom/WireProtocol.ts`, `native/stomp-remote-worker/rw_server.c`,
//! and `native/stomp-render/PROTOCOL.md`.

use std::collections::BTreeMap;
use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;

pub const WIRE_MAGIC_0: u8 = 0x53; // 'S'
pub const WIRE_MAGIC_1: u8 = 0x57; // 'W'
pub const WIRE_VERSION: u8 = 1;
pub const WIRE_HEADER_BYTES: usize = 12;
pub const WIRE_OP_CUSTOM: u8 = 0x7f;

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

#[derive(Debug, Clone)]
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
	pub payload: WireValue,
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
			if shift < 32 {
				v |= ((b & 0x7f) as u32) << shift;
			}
			if (b & 0x80) == 0 {
				return Ok(v);
			}
			shift += 7;
			if shift > 35 {
				return Err("varuint overflow".to_string());
			}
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
		if s.encode_utf16().count() <= 256 {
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
					arr.push(self.read_value()?);
				}
				Ok(WireValue::Array(arr))
			}
			TAG_OBJECT => {
				let n = self.read_varuint()? as usize;
				let mut obj = BTreeMap::new();
				for _ in 0..n {
					let k = self.read_string_tagged()?;
					let v = self.read_value()?;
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

	let mut reader = Reader::new(buf, WIRE_HEADER_BYTES);
	let payload = reader.read_value()?;
	Ok(WireMessage {
		flags,
		opcode,
		seq,
		raw_len,
		payload,
	})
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
	let mut dec = ZlibDecoder::new(data);
	let mut out = Vec::new();
	dec.read_to_end(&mut out)
		.map_err(|e| format!("zlib inflate failed: {e}"))?;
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

	let mut raw = Vec::with_capacity((1 + row_bytes) * (height as usize));
	for y in 0..(height as usize) {
		raw.push(0); // PNG filter type 0 (None)
		let start = y * row_bytes;
		raw.extend_from_slice(&rgba[start..start + row_bytes]);
	}

	let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(6));
	enc.write_all(&raw)
		.map_err(|e| format!("png deflate write failed: {e}"))?;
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
