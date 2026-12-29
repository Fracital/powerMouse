//! Fast zero-dependency LZ4 block compressor and decompressor.
//!
//! Uses the standard raw LZ4 block format (no frame header): sequences of
//! `(token, [extra lit len], literals, offset_u16_le, [extra match len])`,
//! terminated by a final literals-only sequence.

const HASH_BITS: usize = 12;
pub const HASH_SIZE: usize = 1 << HASH_BITS;
const MIN_MATCH: usize = 4;
const LAST_LITERALS: usize = 5;
const MFLIMIT: usize = 12;
const MAX_OFFSET: usize = 65535;

#[inline]
fn read_u32_le(data: &[u8], pos: usize) -> u32 {
	u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]])
}

#[inline]
fn hash_u32(v: u32) -> usize {
	(v.wrapping_mul(2654435761u32) >> (32 - HASH_BITS)) as usize
}

#[inline]
fn write_len(out: &mut Vec<u8>, mut extra: usize) {
	while extra >= 255 {
		out.push(255);
		extra -= 255;
	}
	out.push(extra as u8);
}

#[inline]
fn match_length(src: &[u8], candidate: usize, ip: usize, match_limit: usize) -> usize {
	let max_ml = match_limit - ip;
	let c = &src[candidate + MIN_MATCH..candidate + max_ml];
	let p = &src[ip + MIN_MATCH..match_limit];
	let mut ml = MIN_MATCH;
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

/// Compresses `src` into `out` as a raw LZ4 block, reusing `table` via a
/// monotonic `base` offset to avoid zeroing the 16 KB hash table on every call.
pub fn compress_block_into(
	src: &[u8],
	out: &mut Vec<u8>,
	table: &mut [u32; HASH_SIZE],
	base: &mut u32,
) {
	let n = src.len();
	out.clear();
	let reserve_hint = n + (n / 255) + 16;
	if out.capacity() < reserve_hint {
		out.reserve(reserve_hint - out.len());
	}
	if n < MFLIMIT {
		emit_literals(out, src);
		return;
	}

	let cur_base = if *base == 0 || base.checked_add(n as u32 + 1).is_none() {
		table.fill(0);
		1u32
	} else {
		*base
	};
	*base = cur_base + n as u32;

	let mut anchor = 0usize;
	let mut ip = 0usize;
	let match_limit = n - LAST_LITERALS;
	let mf_limit = n - MFLIMIT;

	while ip <= mf_limit {
		let mut search_match = 64usize;
		let mut found = false;

		while ip <= mf_limit {
			let v = read_u32_le(src, ip);
			let h = hash_u32(v);
			let entry = table[h];
			table[h] = cur_base + ip as u32;
			if entry >= cur_base {
				let candidate = (entry - cur_base) as usize;
				if ip > candidate && ip - candidate <= MAX_OFFSET && read_u32_le(src, candidate) == v
				{
					let lit_len = ip - anchor;
					let ml = match_length(src, candidate, ip, match_limit);
					let token_lit = lit_len.min(15) as u8;
					let token_match = (ml - MIN_MATCH).min(15) as u8;
					out.push((token_lit << 4) | token_match);
					if lit_len >= 15 {
						write_len(out, lit_len - 15);
					}
					out.extend_from_slice(&src[anchor..ip]);
					let offset = (ip - candidate) as u16;
					out.extend_from_slice(&offset.to_le_bytes());
					if ml - MIN_MATCH >= 15 {
						write_len(out, ml - MIN_MATCH - 15);
					}
					ip += ml;
					anchor = ip;
					if ip > 2 && ip - 2 <= mf_limit {
						let h2 = hash_u32(read_u32_le(src, ip - 2));
						table[h2] = cur_base + (ip - 2) as u32;
					}
					found = true;
					break;
				}
			}
			search_match += 1;
			ip += search_match >> 6;
		}
		if !found {
			break;
		}
	}

	emit_literals(out, &src[anchor..]);
}

/// Compresses `src` into a raw LZ4 block.
pub fn compress_block(src: &[u8]) -> Vec<u8> {
	let mut out = Vec::new();
	if src.len() < MFLIMIT {
		out.reserve(src.len() + 16);
		emit_literals(&mut out, src);
		return out;
	}
	let mut table = [0u32; HASH_SIZE];
	let mut base = 1u32;
	compress_block_into(src, &mut out, &mut table, &mut base);
	out
}

fn emit_literals(out: &mut Vec<u8>, lits: &[u8]) {
	let lit_len = lits.len();
	let token_lit = lit_len.min(15) as u8;
	out.push(token_lit << 4);
	if lit_len >= 15 {
		write_len(out, lit_len - 15);
	}
	out.extend_from_slice(lits);
}

/// Decompresses a raw LZ4 block into `out` (cleared first), enforcing `max_output_bytes`.
/// Returns `false` on malformed input or output limit overflow.
pub fn decompress_block_into(src: &[u8], max_output_bytes: usize, out: &mut Vec<u8>) -> bool {
	out.clear();
	let reserve_hint = src.len().saturating_mul(2).min(max_output_bytes);
	if out.capacity() < reserve_hint {
		out.reserve(reserve_hint - out.len());
	}
	let mut ip = 0usize;
	let n = src.len();

	while ip < n {
		let token = src[ip];
		ip += 1;

		let mut lit_len = (token >> 4) as usize;
		if lit_len == 15 {
			loop {
				if ip >= n {
					return false;
				}
				let b = src[ip] as usize;
				ip += 1;
				match lit_len.checked_add(b) {
					Some(v) => lit_len = v,
					None => return false,
				}
				if b != 255 {
					break;
				}
			}
		}

		let lit_end = match ip.checked_add(lit_len) {
			Some(v) => v,
			None => return false,
		};
		if lit_end > n {
			return false;
		}
		match out.len().checked_add(lit_len) {
			Some(next) if next <= max_output_bytes => {}
			_ => return false,
		}
		out.extend_from_slice(&src[ip..lit_end]);
		ip = lit_end;

		if ip >= n {
			break;
		}

		if ip + 2 > n {
			return false;
		}
		let offset = u16::from_le_bytes([src[ip], src[ip + 1]]) as usize;
		ip += 2;
		if offset == 0 || offset > out.len() {
			return false;
		}

		let mut match_len = (token & 0x0f) as usize + MIN_MATCH;
		if (token & 0x0f) == 15 {
			loop {
				if ip >= n {
					return false;
				}
				let b = src[ip] as usize;
				ip += 1;
				match match_len.checked_add(b) {
					Some(v) => match_len = v,
					None => return false,
				}
				if b != 255 {
					break;
				}
			}
		}

		match out.len().checked_add(match_len) {
			Some(next) if next <= max_output_bytes => {}
			_ => return false,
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

	true
}

/// Decompresses a raw LZ4 block into at most `max_output_bytes`.
/// Returns `None` on malformed input or output limit overflow.
pub fn decompress_block(src: &[u8], max_output_bytes: usize) -> Option<Vec<u8>> {
	let mut out = Vec::new();
	if decompress_block_into(src, max_output_bytes, &mut out) {
		Some(out)
	} else {
		None
	}
}
