//! Minimal MVP WebAssembly binary parser for modules emitted by `js2wasm`.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValType {
	I32,
	I64,
	F32,
	F64,
}

pub(crate) fn hex_err(prefix: &str, b: u8) -> String {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut msg = String::with_capacity(prefix.len() + 2);
	msg.push_str(prefix);
	msg.push(HEX[(b >> 4) as usize] as char);
	msg.push(HEX[(b & 0x0f) as usize] as char);
	msg
}

impl ValType {
	pub fn from_byte(b: u8) -> Result<Self, String> {
		match b {
			0x7f => Ok(Self::I32),
			0x7e => Ok(Self::I64),
			0x7d => Ok(Self::F32),
			0x7c => Ok(Self::F64),
			_ => Err(hex_err("unsupported wasm valtype: 0x", b)),
		}
	}
}

#[derive(Debug, Clone)]
pub struct FuncType {
	pub params: Vec<ValType>,
	pub results: Vec<ValType>,
}

#[derive(Debug, Clone)]
pub struct ImportFunc {
	pub module: String,
	pub name: String,
	pub type_idx: u32,
}

#[derive(Debug, Clone)]
pub struct ExportEntry {
	pub name: String,
	pub kind: u8,
	pub index: u32,
}

#[derive(Debug, Clone)]
pub struct ElementSegment {
	pub offset: u32,
	pub func_indices: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct DataSegment {
	pub offset: u32,
	pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct FuncBody {
	pub locals: Vec<ValType>,
	pub code: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct WasmModule {
	pub types: Vec<FuncType>,
	pub imports: Vec<ImportFunc>,
	pub func_type_indices: Vec<u32>,
	pub table_min: u32,
	pub table_max: Option<u32>,
	pub mem_min: u32,
	pub mem_max: Option<u32>,
	pub exports: Vec<ExportEntry>,
	pub elements: Vec<ElementSegment>,
	pub bodies: Vec<FuncBody>,
	pub data_segments: Vec<DataSegment>,
}

impl WasmModule {
	pub fn func_type(&self, func_idx: u32) -> Result<&FuncType, String> {
		let idx = func_idx as usize;
		let type_idx = if idx < self.imports.len() {
			self.imports[idx].type_idx
		} else {
			let local_idx = idx - self.imports.len();
			*self
				.func_type_indices
				.get(local_idx)
				.ok_or_else(|| {
					let mut msg = String::with_capacity(29);
					msg.push_str("invalid func index ");
					crate::push_u64_dec(&mut msg, func_idx as u64);
					msg
				})?
		};
		self.types
			.get(type_idx as usize)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(29);
				msg.push_str("invalid type index ");
				crate::push_u64_dec(&mut msg, type_idx as u64);
				msg
			})
	}

	pub fn export_func(&self, name: &str) -> Option<u32> {
		self.exports
			.iter()
			.find(|e| e.kind == 0x00 && e.name == name)
			.map(|e| e.index)
	}
}

pub struct Cursor<'a> {
	data: &'a [u8],
	pos: usize,
}

impl<'a> Cursor<'a> {
	pub fn new(data: &'a [u8]) -> Self {
		Self { data, pos: 0 }
	}

	pub fn is_eof(&self) -> bool {
		self.pos >= self.data.len()
	}

	pub fn remaining(&self) -> &'a [u8] {
		&self.data[self.pos..]
	}

	pub fn read_u8(&mut self) -> Result<u8, String> {
		let b = *self
			.data
			.get(self.pos)
			.ok_or_else(|| "unexpected EOF reading u8".to_owned())?;
		self.pos += 1;
		Ok(b)
	}

	pub fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], String> {
		let end = self
			.pos
			.checked_add(len)
			.ok_or_else(|| "cursor length overflow".to_owned())?;
		if end > self.data.len() {
			let mut msg = String::with_capacity(80);
			msg.push_str("unexpected EOF reading ");
			crate::push_u64_dec(&mut msg, len as u64);
			msg.push_str(" bytes at offset ");
			crate::push_u64_dec(&mut msg, self.pos as u64);
			return Err(msg);
		}
		let slice = &self.data[self.pos..end];
		self.pos = end;
		Ok(slice)
	}

	pub fn read_uleb128_u32(&mut self) -> Result<u32, String> {
		let mut res: u32 = 0;
		let mut shift: u32 = 0;
		loop {
			let b = self.read_u8()?;
			res |= ((b & 0x7f) as u32) << shift;
			if (b & 0x80) == 0 {
				return Ok(res);
			}
			shift += 7;
			if shift >= 35 {
				return Err("uleb128 u32 overflow".to_owned());
			}
		}
	}

	pub fn read_sleb128_i32(&mut self) -> Result<i32, String> {
		let mut res: i32 = 0;
		let mut shift: u32 = 0;
		loop {
			let b = self.read_u8()?;
			res |= ((b & 0x7f) as i32) << shift;
			shift += 7;
			if (b & 0x80) == 0 {
				if shift < 32 && (b & 0x40) != 0 {
					res |= !0i32 << shift;
				}
				return Ok(res);
			}
			if shift >= 35 {
				return Err("sleb128 i32 overflow".to_owned());
			}
		}
	}

	pub fn read_sleb128_i64(&mut self) -> Result<i64, String> {
		let mut res: i64 = 0;
		let mut shift: u32 = 0;
		loop {
			let b = self.read_u8()?;
			res |= ((b & 0x7f) as i64) << shift;
			shift += 7;
			if (b & 0x80) == 0 {
				if shift < 64 && (b & 0x40) != 0 {
					res |= !0i64 << shift;
				}
				return Ok(res);
			}
			if shift >= 70 {
				return Err("sleb128 i64 overflow".to_owned());
			}
		}
	}

	pub fn read_f64(&mut self) -> Result<f64, String> {
		let bytes = self.read_bytes(8)?;
		let arr: [u8; 8] = bytes.try_into().unwrap();
		Ok(f64::from_le_bytes(arr))
	}

	pub fn read_str(&mut self) -> Result<String, String> {
		let len = self.read_uleb128_u32()? as usize;
		let bytes = self.read_bytes(len)?;
		std::str::from_utf8(bytes)
			.map(|s| s.to_owned())
			.map_err(|e| format!("invalid utf8 in wasm name: {e}"))
	}

	fn read_const_i32_expr(&mut self) -> Result<u32, String> {
		let op = self.read_u8()?;
		if op != 0x41 {
			return Err(hex_err("expected i32.const (0x41) in init expr, got 0x", op));
		}
		let v = self.read_sleb128_i32()?;
		let end = self.read_u8()?;
		if end != 0x0b {
			return Err(hex_err("expected end (0x0b) in init expr, got 0x", end));
		}
		Ok(v as u32)
	}
}

pub fn parse_module(bytes: &[u8]) -> Result<WasmModule, String> {
	let mut cur = Cursor::new(bytes);
	let magic = cur.read_bytes(8)?;
	if magic != [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] {
		return Err("invalid wasm magic or version".to_owned());
	}

	let mut module = WasmModule {
		types: Vec::new(),
		imports: Vec::new(),
		func_type_indices: Vec::new(),
		table_min: 0,
		table_max: None,
		mem_min: 1,
		mem_max: Some(4096),
		exports: Vec::new(),
		elements: Vec::new(),
		bodies: Vec::new(),
		data_segments: Vec::new(),
	};

	while !cur.is_eof() {
		let sec_id = cur.read_u8()?;
		let sec_len = cur.read_uleb128_u32()? as usize;
		let sec_bytes = cur.read_bytes(sec_len)?;
		let mut sc = Cursor::new(sec_bytes);

		match sec_id {
			0 => {} // custom section, ignore
			1 => {
				// Type section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let form = sc.read_u8()?;
					if form != 0x60 {
						return Err(hex_err("expected func type form 0x60, got 0x", form));
					}
					let p_count = sc.read_uleb128_u32()?;
					let mut params = Vec::with_capacity(p_count as usize);
					for _ in 0..p_count {
						params.push(ValType::from_byte(sc.read_u8()?)?);
					}
					let r_count = sc.read_uleb128_u32()?;
					let mut results = Vec::with_capacity(r_count as usize);
					for _ in 0..r_count {
						results.push(ValType::from_byte(sc.read_u8()?)?);
					}
					module.types.push(FuncType { params, results });
				}
			}
			2 => {
				// Import section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let mod_name = sc.read_str()?;
					let name = sc.read_str()?;
					let kind = sc.read_u8()?;
					if kind != 0x00 {
						return Err(hex_err("unsupported import kind 0x", kind));
					}
					let type_idx = sc.read_uleb128_u32()?;
					module.imports.push(ImportFunc {
						module: mod_name,
						name,
						type_idx,
					});
				}
			}
			3 => {
				// Function section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					module.func_type_indices.push(sc.read_uleb128_u32()?);
				}
			}
			4 => {
				// Table section
				let count = sc.read_uleb128_u32()?;
				if count > 0 {
					let elem_type = sc.read_u8()?;
					if elem_type != 0x70 {
						return Err(hex_err("unsupported table elem type 0x", elem_type));
					}
					let flags = sc.read_u8()?;
					module.table_min = sc.read_uleb128_u32()?;
					module.table_max = if (flags & 0x01) != 0 {
						Some(sc.read_uleb128_u32()?)
					} else {
						None
					};
				}
			}
			5 => {
				// Memory section
				let count = sc.read_uleb128_u32()?;
				if count > 0 {
					let flags = sc.read_u8()?;
					module.mem_min = sc.read_uleb128_u32()?;
					module.mem_max = if (flags & 0x01) != 0 {
						Some(sc.read_uleb128_u32()?)
					} else {
						None
					};
				}
			}
			7 => {
				// Export section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let name = sc.read_str()?;
					let kind = sc.read_u8()?;
					let index = sc.read_uleb128_u32()?;
					module.exports.push(ExportEntry { name, kind, index });
				}
			}
			9 => {
				// Element section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let table_idx = sc.read_uleb128_u32()?;
					if table_idx != 0 {
						let mut msg = String::with_capacity(42);
						msg.push_str("unsupported element table index ");
						crate::push_u64_dec(&mut msg, table_idx as u64);
						return Err(msg);
					}
					let offset = sc.read_const_i32_expr()?;
					let fn_count = sc.read_uleb128_u32()?;
					let mut func_indices = Vec::with_capacity(fn_count as usize);
					for _ in 0..fn_count {
						func_indices.push(sc.read_uleb128_u32()?);
					}
					module.elements.push(ElementSegment {
						offset,
						func_indices,
					});
				}
			}
			10 => {
				// Code section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let body_len = sc.read_uleb128_u32()? as usize;
					let body_bytes = sc.read_bytes(body_len)?;
					let mut bc = Cursor::new(body_bytes);
					let local_decl_count = bc.read_uleb128_u32()?;
					let mut locals = Vec::new();
					for _ in 0..local_decl_count {
						let n = bc.read_uleb128_u32()?;
						let vt = ValType::from_byte(bc.read_u8()?)?;
						for _ in 0..n {
							locals.push(vt);
						}
					}
					let code = bc.remaining().to_vec();
					module.bodies.push(FuncBody { locals, code });
				}
			}
			11 => {
				// Data section
				let count = sc.read_uleb128_u32()?;
				for _ in 0..count {
					let mem_idx = sc.read_uleb128_u32()?;
					if mem_idx != 0 {
						let mut msg = String::with_capacity(40);
						msg.push_str("unsupported data memory index ");
						crate::push_u64_dec(&mut msg, mem_idx as u64);
						return Err(msg);
					}
					let offset = sc.read_const_i32_expr()?;
					let byte_len = sc.read_uleb128_u32()? as usize;
					let bytes = sc.read_bytes(byte_len)?.to_vec();
					module.data_segments.push(DataSegment { offset, bytes });
				}
			}
			other => {
				let mut msg = String::with_capacity(31);
				msg.push_str("unsupported wasm section id ");
				crate::push_u64_dec(&mut msg, other as u64);
				return Err(msg);
			}
		}
	}

	if module.func_type_indices.len() != module.bodies.len() {
		let mut msg = String::with_capacity(79);
		msg.push_str("wasm function/code count mismatch: ");
		crate::push_u64_dec(&mut msg, module.func_type_indices.len() as u64);
		msg.push_str(" vs ");
		crate::push_u64_dec(&mut msg, module.bodies.len() as u64);
		return Err(msg);
	}

	Ok(module)
}
