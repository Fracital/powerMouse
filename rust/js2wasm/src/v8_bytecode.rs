//! V8 `SerializedCodeData` header parser, Ignition bytecode decoder, and
//! branch-parity VM matching `Elektron`'s `ek_v8_bytecode` semantics.
//!
//! Pure safe Rust, zero `unsafe`, zero heap allocations in the VM execution loop.

/// Expected upper 16 bits of a V8 `SerializedCodeData` magic word.
pub const V8_MAGIC_BASE: u32 = 0xC0DE_0000;
/// Mask applied to the magic word before comparing with [`V8_MAGIC_BASE`].
pub const V8_MAGIC_MASK: u32 = 0xFFFF_0000;
/// Fixed size in bytes of the V8 `SerializedCodeData` header.
pub const V8_HEADER_BYTES: usize = 28;
/// Number of virtual registers in [`V8Vm`].
pub const V8_MAX_REGS: usize = 32;
/// Hard upper bound on executed instructions per [`V8Vm::exec`] call.
pub const V8_MAX_STEPS: u32 = 65_536;

/// Operand width scale selected by optional `Wide` / `ExtraWide` prefixes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum OperandScale {
	Single = 1,
	Double = 2,
	Quad = 4,
}

impl OperandScale {
	#[inline(always)]
	pub const fn byte_width(self) -> usize {
		self as usize
	}
}

/// Supported V8 Ignition opcodes with `ek_v8_bytecode` parity for shared opcodes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum V8Opcode {
	Wide = 0x00,
	ExtraWide = 0x01,
	LdaZero = 0x0C,
	LdaSmi = 0x0D,
	LdaTrue = 0x10,
	LdaFalse = 0x11,
	Ldar = 0x16,
	Mov = 0x19,
	Star = 0x1D,
	AddSmi = 0x42,
	SubSmi = 0x43,
	MulSmi = 0x44,
	DivSmi = 0x45,
	ModSmi = 0x46,
	BitwiseOrSmi = 0x47,
	BitwiseXorSmi = 0x48,
	BitwiseAndSmi = 0x49,
	ShiftLeftSmi = 0x4A,
	ShiftRightSmi = 0x4B,
	LogicalNot = 0x4E,
	TestEqual = 0x6D,
	TestNotEqual = 0x6E,
	TestLessThan = 0x70,
	TestGreaterThan = 0x71,
	TestLessThanOrEqual = 0x72,
	TestGreaterThanOrEqual = 0x73,
	JumpLoop = 0x89,
	Jump = 0x8A,
	JumpIfTrue = 0x8E,
	JumpIfFalse = 0x90,
	Return = 0xAC,
}

impl V8Opcode {
	/// Converts a raw opcode byte into a [`V8Opcode`], returning `None` if unsupported.
	#[inline(always)]
	pub const fn from_byte(byte: u8) -> Option<Self> {
		match byte {
			0x00 => Some(Self::Wide),
			0x01 => Some(Self::ExtraWide),
			0x0C => Some(Self::LdaZero),
			0x0D => Some(Self::LdaSmi),
			0x10 => Some(Self::LdaTrue),
			0x11 => Some(Self::LdaFalse),
			0x16 => Some(Self::Ldar),
			0x19 => Some(Self::Mov),
			0x1D => Some(Self::Star),
			0x42 => Some(Self::AddSmi),
			0x43 => Some(Self::SubSmi),
			0x44 => Some(Self::MulSmi),
			0x45 => Some(Self::DivSmi),
			0x46 => Some(Self::ModSmi),
			0x47 => Some(Self::BitwiseOrSmi),
			0x48 => Some(Self::BitwiseXorSmi),
			0x49 => Some(Self::BitwiseAndSmi),
			0x4A => Some(Self::ShiftLeftSmi),
			0x4B => Some(Self::ShiftRightSmi),
			0x4E => Some(Self::LogicalNot),
			0x6D => Some(Self::TestEqual),
			0x6E => Some(Self::TestNotEqual),
			0x70 => Some(Self::TestLessThan),
			0x71 => Some(Self::TestGreaterThan),
			0x72 => Some(Self::TestLessThanOrEqual),
			0x73 => Some(Self::TestGreaterThanOrEqual),
			0x89 => Some(Self::JumpLoop),
			0x8A => Some(Self::Jump),
			0x8E => Some(Self::JumpIfTrue),
			0x90 => Some(Self::JumpIfFalse),
			0xAC => Some(Self::Return),
			_ => None,
		}
	}
}

/// Error codes aligned with `ek_v8_status_t` plus division-by-zero protection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum V8Error {
	InvalidArg,
	Truncated,
	BadMagic { actual: u32 },
	BadChecksum { expected: u32, actual: u32 },
	UnknownOpcode { opcode: u8, pc: u32 },
	BranchOutOfBounds { pc: u32, offset: u32 },
	RegisterOutOfBounds { reg: u32 },
	DivisionByZero { pc: u32 },
	StepLimitExceeded { steps: u32 },
}

/// Parsed V8 `SerializedCodeData` header (28 bytes, little-endian).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct V8CodeHeader {
	pub magic: u32,
	pub version_hash: u32,
	pub source_hash: u32,
	pub flag_hash: u32,
	pub ro_snapshot_checksum: u32,
	pub payload_length: u32,
	pub checksum: u32,
}

/// A single decoded Ignition instruction with its operand scale and byte length.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodedInstruction {
	pub offset: u32,
	pub byte_len: u32,
	pub scale: OperandScale,
	pub kind: InstructionKind,
}

/// Operands decoded for each supported Ignition opcode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstructionKind {
	LdaZero,
	LdaSmi(i32),
	LdaTrue,
	LdaFalse,
	Ldar(u32),
	Mov { src: u32, dst: u32 },
	Star(u32),
	AddSmi(i32),
	SubSmi(i32),
	MulSmi(i32),
	DivSmi(i32),
	ModSmi(i32),
	BitwiseOrSmi(i32),
	BitwiseXorSmi(i32),
	BitwiseAndSmi(i32),
	ShiftLeftSmi(i32),
	ShiftRightSmi(i32),
	LogicalNot,
	TestEqual(u32),
	TestNotEqual(u32),
	TestLessThan(u32),
	TestGreaterThan(u32),
	TestLessThanOrEqual(u32),
	TestGreaterThanOrEqual(u32),
	JumpLoop(u32),
	Jump(u32),
	JumpIfTrue(u32),
	JumpIfFalse(u32),
	Return,
}

/// Register-and-accumulator VM state matching `ek_v8_vm_t`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V8Vm {
	pub acc: i64,
	pub regs: [i64; V8_MAX_REGS],
	pub pc: u32,
	pub steps: u32,
	pub branches_taken: u32,
}

impl Default for V8Vm {
	fn default() -> Self {
		Self::new()
	}
}

impl V8Vm {
	/// Creates a zeroed VM state.
	pub const fn new() -> Self {
		Self {
			acc: 0,
			regs: [0; V8_MAX_REGS],
			pc: 0,
			steps: 0,
			branches_taken: 0,
		}
	}

	/// Resets all VM registers, accumulator, program counter, and counters.
	pub fn reset(&mut self) {
		self.acc = 0;
		self.regs = [0; V8_MAX_REGS];
		self.pc = 0;
		self.steps = 0;
		self.branches_taken = 0;
	}

	/// Executes Ignition bytecode starting at `pc = 0` until `Return` or error.
	///
	/// If `max_steps` is `0` or exceeds [`V8_MAX_STEPS`], it is clamped to [`V8_MAX_STEPS`].
	pub fn exec(&mut self, code: &[u8], max_steps: u32) -> Result<i64, V8Error> {
		let code_len = code.len();
		if code_len == 0 {
			return Err(V8Error::InvalidArg);
		}
		let limit = if max_steps == 0 || max_steps > V8_MAX_STEPS {
			V8_MAX_STEPS
		} else {
			max_steps
		};
		self.reset();

		while self.steps < limit {
			let op_pc = self.pc;
			let start = op_pc as usize;
			let byte = *code.get(start).ok_or(V8Error::Truncated)?;

			// Fast path for unscaled (scale == 1) bytecode: fetch operands directly
			// as single bytes without building a DecodedInstruction.
			if byte != 0x00 && byte != 0x01 {
				let mut cursor = start + 1;
				let mut branch_target: Option<u32> = None;
				let mut ret_val: Option<i64> = None;

				match byte {
					0x0C => self.acc = 0, // LdaZero
					0x0D => self.acc = i64::from(read_i8_fast(code, &mut cursor)?), // LdaSmi
					0x10 => self.acc = 1, // LdaTrue
					0x11 => self.acc = 0, // LdaFalse
					0x16 => {
						// Ldar
						let reg = read_u8_fast(code, &mut cursor)?;
						self.acc = reg_load(&self.regs, reg)?;
					}
					0x19 => {
						// Mov
						let src = read_u8_fast(code, &mut cursor)?;
						let dst = read_u8_fast(code, &mut cursor)?;
						let value = reg_load(&self.regs, src)?;
						reg_store(&mut self.regs, dst, value)?;
					}
					0x1D => {
						// Star
						let reg = read_u8_fast(code, &mut cursor)?;
						reg_store(&mut self.regs, reg, self.acc)?;
					}
					0x42 => {
						// AddSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						self.acc = smi_add(self.acc, imm);
					}
					0x43 => {
						// SubSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						self.acc = smi_sub(self.acc, imm);
					}
					0x44 => {
						// MulSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						self.acc = smi_mul(self.acc, imm);
					}
					0x45 => {
						// DivSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						if imm == 0 {
							self.pc = cursor as u32;
							self.steps += 1;
							return Err(V8Error::DivisionByZero { pc: op_pc });
						}
						self.acc = self.acc.wrapping_div(i64::from(imm));
					}
					0x46 => {
						// ModSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						if imm == 0 {
							self.pc = cursor as u32;
							self.steps += 1;
							return Err(V8Error::DivisionByZero { pc: op_pc });
						}
						self.acc = self.acc.wrapping_rem(i64::from(imm));
					}
					0x47 => {
						// BitwiseOrSmi
						self.acc |= i64::from(read_i8_fast(code, &mut cursor)?);
					}
					0x48 => {
						// BitwiseXorSmi
						self.acc ^= i64::from(read_i8_fast(code, &mut cursor)?);
					}
					0x49 => {
						// BitwiseAndSmi
						self.acc &= i64::from(read_i8_fast(code, &mut cursor)?);
					}
					0x4A => {
						// ShiftLeftSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						self.acc = self.acc.wrapping_shl((imm as u32) & 63);
					}
					0x4B => {
						// ShiftRightSmi
						let imm = read_i8_fast(code, &mut cursor)?;
						self.acc = self.acc.wrapping_shr((imm as u32) & 63);
					}
					0x4E => {
						// LogicalNot
						self.acc = if self.acc == 0 { 1 } else { 0 };
					}
					0x6D => {
						// TestEqual
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs == self.acc);
					}
					0x6E => {
						// TestNotEqual
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs != self.acc);
					}
					0x70 => {
						// TestLessThan
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs < self.acc);
					}
					0x71 => {
						// TestGreaterThan
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs > self.acc);
					}
					0x72 => {
						// TestLessThanOrEqual
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs <= self.acc);
					}
					0x73 => {
						// TestGreaterThanOrEqual
						let reg = read_u8_fast(code, &mut cursor)?;
						let lhs = reg_load(&self.regs, reg)?;
						self.acc = i64::from(lhs >= self.acc);
					}
					0x89 => {
						// JumpLoop
						let back = read_u8_fast(code, &mut cursor)?;
						if back > op_pc {
							self.pc = cursor as u32;
							self.steps += 1;
							return Err(V8Error::BranchOutOfBounds {
								pc: op_pc,
								offset: back,
							});
						}
						branch_target = Some(op_pc - back);
					}
					0x8A => {
						// Jump
						let fwd = read_u8_fast(code, &mut cursor)?;
						branch_target = Some(jump_forward_target(op_pc, fwd, code_len)?);
					}
					0x8E => {
						// JumpIfTrue
						let fwd = read_u8_fast(code, &mut cursor)?;
						if self.acc != 0 {
							branch_target = Some(jump_forward_target(op_pc, fwd, code_len)?);
						}
					}
					0x90 => {
						// JumpIfFalse
						let fwd = read_u8_fast(code, &mut cursor)?;
						if self.acc == 0 {
							branch_target = Some(jump_forward_target(op_pc, fwd, code_len)?);
						}
					}
					0xAC => {
						// Return
						ret_val = Some(self.acc);
					}
					_ => {
						return Err(V8Error::UnknownOpcode {
							opcode: byte,
							pc: op_pc,
						});
					}
				}

				self.steps += 1;
				if let Some(target) = branch_target {
					self.pc = target;
					self.branches_taken += 1;
				} else {
					self.pc = u32::try_from(cursor).map_err(|_| V8Error::Truncated)?;
				}
				if let Some(val) = ret_val {
					return Ok(val);
				}
				continue;
			}

			let instr = decode_instruction(code, op_pc)?;
			let next_pc = op_pc.checked_add(instr.byte_len).ok_or(V8Error::Truncated)?;
			self.pc = next_pc;
			self.steps += 1;

			if let Some(val) = self.exec_instruction(instr.kind, op_pc, code_len)? {
				return Ok(val);
			}
		}

		Err(V8Error::StepLimitExceeded { steps: self.steps })
	}

	#[inline(always)]
	fn exec_instruction(
		&mut self,
		kind: InstructionKind,
		op_pc: u32,
		code_len: usize,
	) -> Result<Option<i64>, V8Error> {
		match kind {
			InstructionKind::LdaZero => self.acc = 0,
			InstructionKind::LdaSmi(imm) => self.acc = i64::from(imm),
			InstructionKind::LdaTrue => self.acc = 1,
			InstructionKind::LdaFalse => self.acc = 0,
			InstructionKind::Ldar(reg) => {
				self.acc = reg_load(&self.regs, reg)?;
			}
			InstructionKind::Mov { src, dst } => {
				let value = reg_load(&self.regs, src)?;
				reg_store(&mut self.regs, dst, value)?;
			}
			InstructionKind::Star(reg) => {
				reg_store(&mut self.regs, reg, self.acc)?;
			}
			InstructionKind::AddSmi(imm) => {
				self.acc = smi_add(self.acc, imm);
			}
			InstructionKind::SubSmi(imm) => {
				self.acc = smi_sub(self.acc, imm);
			}
			InstructionKind::MulSmi(imm) => {
				self.acc = smi_mul(self.acc, imm);
			}
			InstructionKind::DivSmi(imm) => {
				if imm == 0 {
					return Err(V8Error::DivisionByZero { pc: op_pc });
				}
				self.acc = self.acc.wrapping_div(i64::from(imm));
			}
			InstructionKind::ModSmi(imm) => {
				if imm == 0 {
					return Err(V8Error::DivisionByZero { pc: op_pc });
				}
				self.acc = self.acc.wrapping_rem(i64::from(imm));
			}
			InstructionKind::BitwiseOrSmi(imm) => {
				self.acc |= i64::from(imm);
			}
			InstructionKind::BitwiseXorSmi(imm) => {
				self.acc ^= i64::from(imm);
			}
			InstructionKind::BitwiseAndSmi(imm) => {
				self.acc &= i64::from(imm);
			}
			InstructionKind::ShiftLeftSmi(imm) => {
				self.acc = self.acc.wrapping_shl((imm as u32) & 63);
			}
			InstructionKind::ShiftRightSmi(imm) => {
				self.acc = self.acc.wrapping_shr((imm as u32) & 63);
			}
			InstructionKind::LogicalNot => {
				self.acc = if self.acc == 0 { 1 } else { 0 };
			}
			InstructionKind::TestEqual(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs == self.acc);
			}
			InstructionKind::TestNotEqual(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs != self.acc);
			}
			InstructionKind::TestLessThan(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs < self.acc);
			}
			InstructionKind::TestGreaterThan(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs > self.acc);
			}
			InstructionKind::TestLessThanOrEqual(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs <= self.acc);
			}
			InstructionKind::TestGreaterThanOrEqual(reg) => {
				let lhs = reg_load(&self.regs, reg)?;
				self.acc = i64::from(lhs >= self.acc);
			}
			InstructionKind::JumpLoop(back) => {
				if back > op_pc {
					return Err(V8Error::BranchOutOfBounds {
						pc: op_pc,
						offset: back,
					});
				}
				self.pc = op_pc - back;
				self.branches_taken += 1;
			}
			InstructionKind::Jump(fwd) => {
				let target = jump_forward_target(op_pc, fwd, code_len)?;
				self.pc = target;
				self.branches_taken += 1;
			}
			InstructionKind::JumpIfTrue(fwd) => {
				if self.acc != 0 {
					let target = jump_forward_target(op_pc, fwd, code_len)?;
					self.pc = target;
					self.branches_taken += 1;
				}
			}
			InstructionKind::JumpIfFalse(fwd) => {
				if self.acc == 0 {
					let target = jump_forward_target(op_pc, fwd, code_len)?;
					self.pc = target;
					self.branches_taken += 1;
				}
			}
			InstructionKind::Return => return Ok(Some(self.acc)),
		}
		Ok(None)
	}
}

/// Computes the Adler-32 checksum matching `ek_v8_adler32`.
pub fn adler32(data: &[u8]) -> u32 {
	const MOD: u32 = 65_521;
	let mut a: u32 = 1;
	let mut b: u32 = 0;
	for &byte in data {
		a = (a + u32::from(byte)) % MOD;
		b = (b + a) % MOD;
	}
	(b << 16) | a
}

/// Parses and validates a V8 `SerializedCodeData` header and its payload checksum.
pub fn parse_header(buf: &[u8]) -> Result<V8CodeHeader, V8Error> {
	if buf.len() < V8_HEADER_BYTES {
		return Err(V8Error::Truncated);
	}
	let magic = read_u32_le(buf, 0)?;
	if (magic & V8_MAGIC_MASK) != V8_MAGIC_BASE {
		return Err(V8Error::BadMagic { actual: magic });
	}
	let hdr = V8CodeHeader {
		magic,
		version_hash: read_u32_le(buf, 4)?,
		source_hash: read_u32_le(buf, 8)?,
		flag_hash: read_u32_le(buf, 12)?,
		ro_snapshot_checksum: read_u32_le(buf, 16)?,
		payload_length: read_u32_le(buf, 20)?,
		checksum: read_u32_le(buf, 24)?,
	};
	let payload_len = hdr.payload_length as usize;
	if payload_len > buf.len() - V8_HEADER_BYTES {
		return Err(V8Error::Truncated);
	}
	let payload = &buf[V8_HEADER_BYTES..V8_HEADER_BYTES + payload_len];
	let actual = adler32(payload);
	if actual != hdr.checksum {
		return Err(V8Error::BadChecksum {
			expected: hdr.checksum,
			actual,
		});
	}
	Ok(hdr)
}

/// Decodes a single Ignition instruction at byte offset `pc`.
pub fn decode_instruction(code: &[u8], pc: u32) -> Result<DecodedInstruction, V8Error> {
	let start = pc as usize;
	let mut cursor = start;
	let mut byte = *code.get(cursor).ok_or(V8Error::Truncated)?;
	cursor += 1;

	let scale = match byte {
		0x00 => {
			byte = *code.get(cursor).ok_or(V8Error::Truncated)?;
			cursor += 1;
			OperandScale::Double
		}
		0x01 => {
			byte = *code.get(cursor).ok_or(V8Error::Truncated)?;
			cursor += 1;
			OperandScale::Quad
		}
		_ => OperandScale::Single,
	};

	let opcode = V8Opcode::from_byte(byte).ok_or(V8Error::UnknownOpcode {
		opcode: byte,
		pc,
	})?;

	let kind = match opcode {
		V8Opcode::Wide | V8Opcode::ExtraWide => {
			return Err(V8Error::UnknownOpcode { opcode: byte, pc });
		}
		V8Opcode::LdaZero => InstructionKind::LdaZero,
		V8Opcode::LdaSmi => InstructionKind::LdaSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::LdaTrue => InstructionKind::LdaTrue,
		V8Opcode::LdaFalse => InstructionKind::LdaFalse,
		V8Opcode::Ldar => InstructionKind::Ldar(read_scaled_u(code, &mut cursor, scale)?),
		V8Opcode::Mov => {
			let src = read_scaled_u(code, &mut cursor, scale)?;
			let dst = read_scaled_u(code, &mut cursor, scale)?;
			InstructionKind::Mov { src, dst }
		}
		V8Opcode::Star => InstructionKind::Star(read_scaled_u(code, &mut cursor, scale)?),
		V8Opcode::AddSmi => InstructionKind::AddSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::SubSmi => InstructionKind::SubSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::MulSmi => InstructionKind::MulSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::DivSmi => InstructionKind::DivSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::ModSmi => InstructionKind::ModSmi(read_scaled_i(code, &mut cursor, scale)?),
		V8Opcode::BitwiseOrSmi => {
			InstructionKind::BitwiseOrSmi(read_scaled_i(code, &mut cursor, scale)?)
		}
		V8Opcode::BitwiseXorSmi => {
			InstructionKind::BitwiseXorSmi(read_scaled_i(code, &mut cursor, scale)?)
		}
		V8Opcode::BitwiseAndSmi => {
			InstructionKind::BitwiseAndSmi(read_scaled_i(code, &mut cursor, scale)?)
		}
		V8Opcode::ShiftLeftSmi => {
			InstructionKind::ShiftLeftSmi(read_scaled_i(code, &mut cursor, scale)?)
		}
		V8Opcode::ShiftRightSmi => {
			InstructionKind::ShiftRightSmi(read_scaled_i(code, &mut cursor, scale)?)
		}
		V8Opcode::LogicalNot => InstructionKind::LogicalNot,
		V8Opcode::TestEqual => InstructionKind::TestEqual(read_scaled_u(code, &mut cursor, scale)?),
		V8Opcode::TestNotEqual => {
			InstructionKind::TestNotEqual(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::TestLessThan => {
			InstructionKind::TestLessThan(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::TestGreaterThan => {
			InstructionKind::TestGreaterThan(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::TestLessThanOrEqual => {
			InstructionKind::TestLessThanOrEqual(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::TestGreaterThanOrEqual => {
			InstructionKind::TestGreaterThanOrEqual(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::JumpLoop => InstructionKind::JumpLoop(read_scaled_u(code, &mut cursor, scale)?),
		V8Opcode::Jump => InstructionKind::Jump(read_scaled_u(code, &mut cursor, scale)?),
		V8Opcode::JumpIfTrue => {
			InstructionKind::JumpIfTrue(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::JumpIfFalse => {
			InstructionKind::JumpIfFalse(read_scaled_u(code, &mut cursor, scale)?)
		}
		V8Opcode::Return => InstructionKind::Return,
	};

	let byte_len = u32::try_from(cursor - start).map_err(|_| V8Error::Truncated)?;
	Ok(DecodedInstruction {
		offset: pc,
		byte_len,
		scale,
		kind,
	})
}

/// Decodes an entire Ignition bytecode stream sequentially from offset 0.
pub fn decode_all(code: &[u8]) -> Result<Vec<DecodedInstruction>, V8Error> {
	let mut out = Vec::new();
	let mut pc: u32 = 0;
	while (pc as usize) < code.len() {
		let instr = decode_instruction(code, pc)?;
		pc = pc.checked_add(instr.byte_len).ok_or(V8Error::Truncated)?;
		out.push(instr);
	}
	Ok(out)
}

#[inline(always)]
fn read_u32_le(buf: &[u8], offset: usize) -> Result<u32, V8Error> {
	let bytes = buf.get(offset..offset + 4).ok_or(V8Error::Truncated)?;
	Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

#[inline(always)]
fn read_u8_fast(code: &[u8], cursor: &mut usize) -> Result<u32, V8Error> {
	let byte = *code.get(*cursor).ok_or(V8Error::Truncated)?;
	*cursor += 1;
	Ok(u32::from(byte))
}

#[inline(always)]
fn read_i8_fast(code: &[u8], cursor: &mut usize) -> Result<i32, V8Error> {
	let byte = *code.get(*cursor).ok_or(V8Error::Truncated)?;
	*cursor += 1;
	Ok(i32::from(byte as i8))
}

#[inline(always)]
fn reg_load(regs: &[i64; V8_MAX_REGS], reg: u32) -> Result<i64, V8Error> {
	regs.get(reg as usize)
		.copied()
		.ok_or(V8Error::RegisterOutOfBounds { reg })
}

#[inline(always)]
fn reg_store(regs: &mut [i64; V8_MAX_REGS], reg: u32, value: i64) -> Result<(), V8Error> {
	let slot = regs
		.get_mut(reg as usize)
		.ok_or(V8Error::RegisterOutOfBounds { reg })?;
	*slot = value;
	Ok(())
}

#[inline(always)]
fn smi_add(acc: i64, imm: i32) -> i64 {
	acc.wrapping_add(i64::from(imm))
}

#[inline(always)]
fn smi_sub(acc: i64, imm: i32) -> i64 {
	acc.wrapping_sub(i64::from(imm))
}

#[inline(always)]
fn smi_mul(acc: i64, imm: i32) -> i64 {
	acc.wrapping_mul(i64::from(imm))
}

#[inline(always)]
fn read_scaled_u(code: &[u8], cursor: &mut usize, scale: OperandScale) -> Result<u32, V8Error> {
	if scale == OperandScale::Single {
		return read_u8_fast(code, cursor);
	}
	let width = scale.byte_width();
	let bytes = code
		.get(*cursor..*cursor + width)
		.ok_or(V8Error::Truncated)?;
	*cursor += width;
	Ok(match scale {
		OperandScale::Single => u32::from(bytes[0]),
		OperandScale::Double => u32::from(u16::from_le_bytes([bytes[0], bytes[1]])),
		OperandScale::Quad => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
	})
}

#[inline(always)]
fn read_scaled_i(code: &[u8], cursor: &mut usize, scale: OperandScale) -> Result<i32, V8Error> {
	if scale == OperandScale::Single {
		return read_i8_fast(code, cursor);
	}
	let width = scale.byte_width();
	let bytes = code
		.get(*cursor..*cursor + width)
		.ok_or(V8Error::Truncated)?;
	*cursor += width;
	Ok(match scale {
		OperandScale::Single => i32::from(bytes[0] as i8),
		OperandScale::Double => i32::from(i16::from_le_bytes([bytes[0], bytes[1]])),
		OperandScale::Quad => i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
	})
}

#[inline(always)]
fn jump_forward_target(op_pc: u32, fwd: u32, code_len: usize) -> Result<u32, V8Error> {
	let target = (op_pc as usize)
		.checked_add(fwd as usize)
		.filter(|&t| t < code_len)
		.ok_or(V8Error::BranchOutOfBounds {
			pc: op_pc,
			offset: fwd,
		})?;
	u32::try_from(target).map_err(|_| V8Error::BranchOutOfBounds {
		pc: op_pc,
		offset: fwd,
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	fn build_header(
		magic: u32,
		version_hash: u32,
		source_hash: u32,
		flag_hash: u32,
		ro_snapshot_checksum: u32,
		payload: &[u8],
		checksum_override: Option<u32>,
	) -> Vec<u8> {
		let mut buf = Vec::with_capacity(V8_HEADER_BYTES + payload.len());
		buf.extend_from_slice(&magic.to_le_bytes());
		buf.extend_from_slice(&version_hash.to_le_bytes());
		buf.extend_from_slice(&source_hash.to_le_bytes());
		buf.extend_from_slice(&flag_hash.to_le_bytes());
		buf.extend_from_slice(&ro_snapshot_checksum.to_le_bytes());
		buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
		let csum = checksum_override.unwrap_or_else(|| adler32(payload));
		buf.extend_from_slice(&csum.to_le_bytes());
		buf.extend_from_slice(payload);
		buf
	}

	#[test]
	fn adler32_matches_reference_vectors() {
		assert_eq!(adler32(b""), 1);
		assert_eq!(adler32(b"Wikipedia"), 0x11E6_0398);
		assert_eq!(adler32(b"abc"), 0x024D_0127);
	}

	#[test]
	fn parse_valid_header_and_payload() {
		let payload = [V8Opcode::LdaSmi as u8, 42, V8Opcode::Return as u8];
		let buf = build_header(
			V8_MAGIC_BASE | 0x0000_0042,
			0x1122_3344,
			0x5566_7788,
			0x99AA_BBCC,
			0xDDEE_FF00,
			&payload,
			None,
		);
		let hdr = parse_header(&buf).expect("valid header");
		assert_eq!(hdr.magic, 0xC0DE_0042);
		assert_eq!(hdr.version_hash, 0x1122_3344);
		assert_eq!(hdr.source_hash, 0x5566_7788);
		assert_eq!(hdr.flag_hash, 0x99AA_BBCC);
		assert_eq!(hdr.ro_snapshot_checksum, 0xDDEE_FF00);
		assert_eq!(hdr.payload_length, payload.len() as u32);
		assert_eq!(hdr.checksum, adler32(&payload));
	}

	#[test]
	fn parse_header_rejects_corrupt_magic_and_bad_checksum() {
		let payload = [V8Opcode::LdaZero as u8, V8Opcode::Return as u8];
		let bad_magic = build_header(0xDEAD_0001, 1, 2, 3, 4, &payload, None);
		assert_eq!(
			parse_header(&bad_magic),
			Err(V8Error::BadMagic { actual: 0xDEAD_0001 })
		);

		let bad_csum = build_header(V8_MAGIC_BASE | 1, 1, 2, 3, 4, &payload, Some(0x1234_5678));
		assert_eq!(
			parse_header(&bad_csum),
			Err(V8Error::BadChecksum {
				expected: 0x1234_5678,
				actual: adler32(&payload),
			})
		);
	}

	#[test]
	fn parse_header_rejects_truncated_header_and_payload() {
		assert_eq!(parse_header(&[0u8; V8_HEADER_BYTES - 1]), Err(V8Error::Truncated));
		let payload = [1u8, 2, 3, 4];
		let mut buf = build_header(V8_MAGIC_BASE, 0, 0, 0, 0, &payload, None);
		buf.pop();
		assert_eq!(parse_header(&buf), Err(V8Error::Truncated));
	}

	#[test]
	fn vm_arithmetic_ops_and_registers() {
		// acc = 10; r0 = acc; acc = (acc + 5 - 3) * 4 / 6 % 5 -> 48/6=8, 8%5=3; r1 = r0; r1 + acc = 13
		let code = [
			V8Opcode::LdaSmi as u8,
			10,
			V8Opcode::Star as u8,
			0,
			V8Opcode::AddSmi as u8,
			5,
			V8Opcode::SubSmi as u8,
			3,
			V8Opcode::MulSmi as u8,
			4,
			V8Opcode::DivSmi as u8,
			6,
			V8Opcode::ModSmi as u8,
			5,
			V8Opcode::Mov as u8,
			0,
			1,
			V8Opcode::Star as u8,
			2,
			V8Opcode::Ldar as u8,
			1,
			V8Opcode::AddSmi as u8,
			(-2i8) as u8,
			V8Opcode::Return as u8,
		];
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(8));
		assert_eq!(vm.regs[0], 10);
		assert_eq!(vm.regs[1], 10);
		assert_eq!(vm.regs[2], 3);
	}

	#[test]
	fn vm_bitwise_and_shift_ops() {
		// (((0x0F | 0x30) ^ 0x15) & 0x3F) << 2 >> 1 = ((0x3F ^ 0x15) & 0x3F) << 2 >> 1 = 0x2A * 2 = 84
		let code = [
			V8Opcode::LdaSmi as u8,
			0x0F,
			V8Opcode::BitwiseOrSmi as u8,
			0x30,
			V8Opcode::BitwiseXorSmi as u8,
			0x15,
			V8Opcode::BitwiseAndSmi as u8,
			0x3F,
			V8Opcode::ShiftLeftSmi as u8,
			2,
			V8Opcode::ShiftRightSmi as u8,
			1,
			V8Opcode::Return as u8,
		];
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(84));
	}

	#[test]
	fn vm_booleans_logical_not_and_comparisons() {
		// r0 = 10
		let mut vm = V8Vm::new();
		let cases = [
			(V8Opcode::TestEqual, 10, 1),
			(V8Opcode::TestEqual, 11, 0),
			(V8Opcode::TestNotEqual, 11, 1),
			(V8Opcode::TestNotEqual, 10, 0),
			(V8Opcode::TestLessThan, 20, 1),
			(V8Opcode::TestLessThan, 10, 0),
			(V8Opcode::TestGreaterThan, 5, 1),
			(V8Opcode::TestGreaterThan, 10, 0),
			(V8Opcode::TestLessThanOrEqual, 10, 1),
			(V8Opcode::TestLessThanOrEqual, 9, 0),
			(V8Opcode::TestGreaterThanOrEqual, 10, 1),
			(V8Opcode::TestGreaterThanOrEqual, 11, 0),
		];
		for (op, rhs, expected) in cases {
			let code = [
				V8Opcode::LdaSmi as u8,
				10,
				V8Opcode::Star as u8,
				0,
				V8Opcode::LdaSmi as u8,
				rhs as i8 as u8,
				op as u8,
				0,
				V8Opcode::Return as u8,
			];
			assert_eq!(vm.exec(&code, 0), Ok(expected), "opcode {op:?} rhs {rhs}");
		}

		let not_code = [
			V8Opcode::LdaTrue as u8,
			V8Opcode::LogicalNot as u8,
			V8Opcode::Star as u8,
			0,
			V8Opcode::LdaFalse as u8,
			V8Opcode::LogicalNot as u8,
			V8Opcode::Return as u8,
		];
		assert_eq!(vm.exec(&not_code, 0), Ok(1));
		assert_eq!(vm.regs[0], 0);
	}

	#[test]
	fn vm_branch_loop_counts_down_to_zero() {
		// pc 0: LdaSmi 5
		// pc 2: Star r0
		// pc 4: SubSmi 1
		// pc 6: JumpIfTrue +4  -> pc 10 (wait: JumpIfTrue skips to pc 10; we loop at pc 8)
		// Better:
		// pc 0: LdaSmi 5
		// pc 2: Star r0          (stores counter)
		// pc 4: LdaZero          (acc = 0)
		// pc 5: TestEqual r0     (acc = r0 == 0)
		// pc 7: JumpIfTrue +8    -> pc 15 (Return)
		// pc 9: Ldar r0
		// pc 11: SubSmi 1
		// pc 13: JumpLoop 11     -> pc 2 (Star r0)
		// pc 15: Ldar r0
		// pc 17: Return
		let code = [
			V8Opcode::LdaSmi as u8,
			5,
			V8Opcode::Star as u8,
			0,
			V8Opcode::LdaZero as u8,
			V8Opcode::TestEqual as u8,
			0,
			V8Opcode::JumpIfTrue as u8,
			8,
			V8Opcode::Ldar as u8,
			0,
			V8Opcode::SubSmi as u8,
			1,
			V8Opcode::JumpLoop as u8,
			11,
			V8Opcode::Ldar as u8,
			0,
			V8Opcode::Return as u8,
		];
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(0));
		assert_eq!(vm.regs[0], 0);
		assert_eq!(vm.branches_taken, 6);
	}

	#[test]
	fn vm_jump_and_jump_if_false() {
		// pc 0: LdaFalse
		// pc 1: JumpIfFalse +4 -> pc 5
		// pc 3: LdaSmi 99
		// pc 5: Jump +4        -> pc 9
		// pc 7: LdaSmi 88
		// pc 9: LdaSmi 7
		// pc 11: Return
		let code = [
			V8Opcode::LdaFalse as u8,
			V8Opcode::JumpIfFalse as u8,
			4,
			V8Opcode::LdaSmi as u8,
			99,
			V8Opcode::Jump as u8,
			4,
			V8Opcode::LdaSmi as u8,
			88,
			V8Opcode::LdaSmi as u8,
			7,
			V8Opcode::Return as u8,
		];
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(7));
		assert_eq!(vm.branches_taken, 2);
	}

	#[test]
	fn vm_wide_and_extra_wide_operands() {
		let mut code = Vec::new();
		code.push(V8Opcode::Wide as u8);
		code.push(V8Opcode::LdaSmi as u8);
		code.extend_from_slice(&1000i16.to_le_bytes());
		code.push(V8Opcode::ExtraWide as u8);
		code.push(V8Opcode::AddSmi as u8);
		code.extend_from_slice(&100_000i32.to_le_bytes());
		code.push(V8Opcode::Return as u8);
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(101_000));
	}

	#[test]
	fn vm_division_and_modulo_by_zero_trap() {
		let div_code = [
			V8Opcode::LdaSmi as u8,
			10,
			V8Opcode::DivSmi as u8,
			0,
			V8Opcode::Return as u8,
		];
		let mod_code = [
			V8Opcode::LdaSmi as u8,
			10,
			V8Opcode::ModSmi as u8,
			0,
			V8Opcode::Return as u8,
		];
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&div_code, 0), Err(V8Error::DivisionByZero { pc: 2 }));
		assert_eq!(vm.exec(&mod_code, 0), Err(V8Error::DivisionByZero { pc: 2 }));
	}

	#[test]
	fn vm_step_limit_trap() {
		// pc 0: LdaZero
		// pc 1: JumpLoop 1 -> pc 0 (infinite loop)
		let code = [V8Opcode::LdaZero as u8, V8Opcode::JumpLoop as u8, 1];
		let mut vm = V8Vm::new();
		assert_eq!(
			vm.exec(&code, 32),
			Err(V8Error::StepLimitExceeded { steps: 32 })
		);
	}

	#[test]
	fn vm_error_paths_and_decode_all() {
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&[], 0), Err(V8Error::InvalidArg));
		assert_eq!(
			vm.exec(&[V8Opcode::Star as u8, V8_MAX_REGS as u8], 0),
			Err(V8Error::RegisterOutOfBounds {
				reg: V8_MAX_REGS as u32
			})
		);
		assert_eq!(
			vm.exec(&[V8Opcode::JumpLoop as u8, 1], 0),
			Err(V8Error::BranchOutOfBounds { pc: 0, offset: 1 })
		);
		assert_eq!(
			vm.exec(&[V8Opcode::Jump as u8, 9], 0),
			Err(V8Error::BranchOutOfBounds { pc: 0, offset: 9 })
		);
		assert_eq!(
			vm.exec(&[0xFF], 0),
			Err(V8Error::UnknownOpcode { opcode: 0xFF, pc: 0 })
		);
		assert_eq!(
			vm.exec(&[V8Opcode::Wide as u8, V8Opcode::Wide as u8], 0),
			Err(V8Error::UnknownOpcode {
				opcode: V8Opcode::Wide as u8,
				pc: 0
			})
		);

		let stream = [
			V8Opcode::LdaZero as u8,
			V8Opcode::Wide as u8,
			V8Opcode::LdaSmi as u8,
			0x2C,
			0x01,
			V8Opcode::Return as u8,
		];
		let decoded = decode_all(&stream).expect("decode_all succeeded");
		assert_eq!(decoded.len(), 3);
		assert_eq!(decoded[0].kind, InstructionKind::LdaZero);
		assert_eq!(decoded[1].scale, OperandScale::Double);
		assert_eq!(decoded[1].kind, InstructionKind::LdaSmi(300));
		assert_eq!(decoded[2].kind, InstructionKind::Return);
	}

	#[test]
	fn test_all_29_opcodes_and_serialized_roundtrip() {
		let mut code: Vec<u8> = Vec::new();
		// Arithmetic, bitwise, shift, and register moves.
		code.extend_from_slice(&[
			V8Opcode::LdaZero as u8,
			V8Opcode::Star as u8,
			0, // r0 = 0
			V8Opcode::LdaSmi as u8,
			12,
			V8Opcode::AddSmi as u8,
			8, // 20
			V8Opcode::SubSmi as u8,
			5, // 15
			V8Opcode::MulSmi as u8,
			4, // 60
			V8Opcode::DivSmi as u8,
			3, // 20
			V8Opcode::ModSmi as u8,
			6, // 2
			V8Opcode::BitwiseOrSmi as u8,
			0x10, // 18
			V8Opcode::BitwiseXorSmi as u8,
			0x05, // 23
			V8Opcode::BitwiseAndSmi as u8,
			0x0F, // 7
			V8Opcode::ShiftLeftSmi as u8,
			3, // 56
			V8Opcode::ShiftRightSmi as u8,
			2, // 14
			V8Opcode::Star as u8,
			1, // r1 = 14
			V8Opcode::Mov as u8,
			1,
			2, // r2 = 14
			V8Opcode::Ldar as u8,
			2, // acc = 14
			V8Opcode::TestEqual as u8,
			1, // 14 == 14 -> 1
			V8Opcode::LogicalNot as u8, // 0
			// JumpIfFalse over LdaSmi 99 (4 bytes forward from JumpIfFalse)
			V8Opcode::JumpIfFalse as u8,
			4,
			V8Opcode::LdaSmi as u8,
			99,
			// JumpIfTrue over LdaSmi 98
			V8Opcode::LdaTrue as u8,
			V8Opcode::JumpIfTrue as u8,
			4,
			V8Opcode::LdaSmi as u8,
			98,
			// Jump over LdaSmi 97
			V8Opcode::LdaFalse as u8,
			V8Opcode::Jump as u8,
			4,
			V8Opcode::LdaSmi as u8,
			97,
			// Remaining comparisons against r0 (0) and r2 (14)
			V8Opcode::Ldar as u8,
			2,
			V8Opcode::TestNotEqual as u8,
			0, // 0 != 14 -> 1
			V8Opcode::Star as u8,
			3,
			V8Opcode::LdaSmi as u8,
			20,
			V8Opcode::TestLessThan as u8,
			2, // 14 < 20 -> 1
			V8Opcode::Star as u8,
			4,
			V8Opcode::LdaSmi as u8,
			10,
			V8Opcode::TestGreaterThan as u8,
			2, // 14 > 10 -> 1
			V8Opcode::Star as u8,
			5,
			V8Opcode::LdaSmi as u8,
			14,
			V8Opcode::TestLessThanOrEqual as u8,
			2, // 14 <= 14 -> 1
			V8Opcode::Star as u8,
			6,
			V8Opcode::LdaSmi as u8,
			14,
			V8Opcode::TestGreaterThanOrEqual as u8,
			2, // 14 >= 14 -> 1
			V8Opcode::Star as u8,
			7,
		]);

		// Countdown loop exercising JumpLoop (3 -> 2 -> 1 -> 0).
		code.extend_from_slice(&[V8Opcode::LdaSmi as u8, 3]);
		let loop_head = code.len();
		code.extend_from_slice(&[
			V8Opcode::Star as u8,
			8,
			V8Opcode::SubSmi as u8,
			1,
			V8Opcode::JumpIfFalse as u8,
			4, // skip JumpLoop (2 bytes) + self (2 bytes)
		]);
		let back_offset = (code.len() - loop_head) as u8;
		code.extend_from_slice(&[V8Opcode::JumpLoop as u8, back_offset]);

		// Wide (OperandScale::Double) and ExtraWide (OperandScale::Quad) scaling.
		code.push(V8Opcode::Wide as u8);
		code.push(V8Opcode::LdaSmi as u8);
		code.extend_from_slice(&500i16.to_le_bytes());
		code.push(V8Opcode::Wide as u8);
		code.push(V8Opcode::Star as u8);
		code.extend_from_slice(&9u16.to_le_bytes());
		code.push(V8Opcode::ExtraWide as u8);
		code.push(V8Opcode::AddSmi as u8);
		code.extend_from_slice(&70_000i32.to_le_bytes());
		code.push(V8Opcode::ExtraWide as u8);
		code.push(V8Opcode::Star as u8);
		code.extend_from_slice(&10u32.to_le_bytes());
		code.push(V8Opcode::ExtraWide as u8);
		code.push(V8Opcode::Ldar as u8);
		code.extend_from_slice(&10u32.to_le_bytes());
		code.push(V8Opcode::Return as u8);

		// Wrap in V8 SerializedCodeData header with Adler-32 checksum and roundtrip.
		let serialized = build_header(
			V8_MAGIC_BASE | 0x0000_001D,
			0xCAFE_BABE,
			0x0102_0304,
			0x0506_0708,
			0x090A_0B0C,
			&code,
			None,
		);
		let hdr = parse_header(&serialized).expect("valid serialized header");
		assert_eq!(hdr.magic, V8_MAGIC_BASE | 0x0000_001D);
		assert_eq!(hdr.version_hash, 0xCAFE_BABE);
		assert_eq!(hdr.source_hash, 0x0102_0304);
		assert_eq!(hdr.flag_hash, 0x0506_0708);
		assert_eq!(hdr.ro_snapshot_checksum, 0x090A_0B0C);
		assert_eq!(hdr.payload_length, code.len() as u32);
		assert_eq!(hdr.checksum, adler32(&code));

		// Single-bit payload flip must fail Adler-32 validation.
		let mut corrupted = serialized.clone();
		corrupted[V8_HEADER_BYTES] ^= 0x01;
		assert!(matches!(
			parse_header(&corrupted),
			Err(V8Error::BadChecksum { .. })
		));

		// Decode payload and confirm all 29 opcodes plus Single/Double/Quad scales.
		let payload = &serialized[V8_HEADER_BYTES..V8_HEADER_BYTES + hdr.payload_length as usize];
		let decoded = decode_all(payload).expect("decode_all payload");
		let mut seen_ops = [false; 29];
		let mut seen_single = false;
		let mut seen_double = false;
		let mut seen_quad = false;
		for instr in &decoded {
			match instr.scale {
				OperandScale::Single => seen_single = true,
				OperandScale::Double => seen_double = true,
				OperandScale::Quad => seen_quad = true,
			}
			let idx = match instr.kind {
				InstructionKind::LdaZero => 0,
				InstructionKind::LdaSmi(_) => 1,
				InstructionKind::LdaTrue => 2,
				InstructionKind::LdaFalse => 3,
				InstructionKind::Ldar(_) => 4,
				InstructionKind::Mov { .. } => 5,
				InstructionKind::Star(_) => 6,
				InstructionKind::AddSmi(_) => 7,
				InstructionKind::SubSmi(_) => 8,
				InstructionKind::MulSmi(_) => 9,
				InstructionKind::DivSmi(_) => 10,
				InstructionKind::ModSmi(_) => 11,
				InstructionKind::BitwiseOrSmi(_) => 12,
				InstructionKind::BitwiseXorSmi(_) => 13,
				InstructionKind::BitwiseAndSmi(_) => 14,
				InstructionKind::ShiftLeftSmi(_) => 15,
				InstructionKind::ShiftRightSmi(_) => 16,
				InstructionKind::LogicalNot => 17,
				InstructionKind::TestEqual(_) => 18,
				InstructionKind::TestNotEqual(_) => 19,
				InstructionKind::TestLessThan(_) => 20,
				InstructionKind::TestGreaterThan(_) => 21,
				InstructionKind::TestLessThanOrEqual(_) => 22,
				InstructionKind::TestGreaterThanOrEqual(_) => 23,
				InstructionKind::JumpLoop(_) => 24,
				InstructionKind::Jump(_) => 25,
				InstructionKind::JumpIfTrue(_) => 26,
				InstructionKind::JumpIfFalse(_) => 27,
				InstructionKind::Return => 28,
			};
			seen_ops[idx] = true;
		}
		assert!(seen_ops.iter().all(|&s| s), "missing opcode: {seen_ops:?}");
		assert!(seen_single && seen_double && seen_quad);

		// Execute the roundtripped payload and verify exact VM state.
		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(payload, 0), Ok(70_500));
		assert_eq!(vm.regs[0], 0);
		assert_eq!(vm.regs[1], 14);
		assert_eq!(vm.regs[2], 14);
		assert_eq!(vm.regs[3], 1);
		assert_eq!(vm.regs[4], 1);
		assert_eq!(vm.regs[5], 1);
		assert_eq!(vm.regs[6], 1);
		assert_eq!(vm.regs[7], 1);
		assert_eq!(vm.regs[8], 1);
		assert_eq!(vm.regs[9], 500);
		assert_eq!(vm.regs[10], 70_500);
		assert_eq!(vm.branches_taken, 6);
	}

	#[test]
	fn bench_v8_vm_throughput() {
		// Exact 10,000-step Ignition loop:
		// pc 0:  Wide LdaSmi 2499   (1 step)
		// pc 4:  SubSmi 1           (loop head)
		// pc 6:  Star r0
		// pc 8:  JumpIfFalse +4     (-> pc 12)
		// pc 10: JumpLoop 6         (-> pc 4)
		// pc 12: Ldar r0
		// pc 14: AddSmi 0
		// pc 16: Star r1
		// pc 18: Return
		// Steps: 1 + 2498 * 4 + 3 + 4 = 10,000
		let mut code = Vec::with_capacity(19);
		code.push(V8Opcode::Wide as u8);
		code.push(V8Opcode::LdaSmi as u8);
		code.extend_from_slice(&2499i16.to_le_bytes());
		code.extend_from_slice(&[
			V8Opcode::SubSmi as u8,
			1,
			V8Opcode::Star as u8,
			0,
			V8Opcode::JumpIfFalse as u8,
			4,
			V8Opcode::JumpLoop as u8,
			6,
			V8Opcode::Ldar as u8,
			0,
			V8Opcode::AddSmi as u8,
			0,
			V8Opcode::Star as u8,
			1,
			V8Opcode::Return as u8,
		]);

		let mut vm = V8Vm::new();
		assert_eq!(vm.exec(&code, 0), Ok(0));
		assert_eq!(vm.steps, 10_000);
		assert_eq!(vm.branches_taken, 2_499);

		const RUNS: u64 = 1_000;
		let start = std::time::Instant::now();
		for _ in 0..RUNS {
			let res = vm.exec(std::hint::black_box(&code), 0);
			std::hint::black_box(res).expect("loop exec succeeded");
		}
		let elapsed = start.elapsed();
		let total_ops = RUNS * u64::from(vm.steps);
		let elapsed_secs = elapsed.as_secs_f64();
		let mops = (total_ops as f64) / elapsed_secs / 1_000_000.0;
		println!(
			"bench_v8_vm_throughput: steps_per_run={} runs={} elapsed_us={:.2} per_run_us={:.2} mops={:.2}",
			vm.steps,
			RUNS,
			elapsed_secs * 1_000_000.0,
			(elapsed_secs * 1_000_000.0) / (RUNS as f64),
			mops,
		);
	}
}
