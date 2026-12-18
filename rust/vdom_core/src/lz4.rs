//! Fast zero-dependency LZ4 block compressor and decompressor.
//!
//! Uses the standard raw LZ4 block format (no frame header): sequences of
//! `(token, [extra lit len], literals, offset_u16_le, [extra match len])`,
//! terminated by a final literals-only sequence.

const HASH_BITS: usize = 12;
const HASH_SIZE: usize = 1 << HASH_BITS;
const MIN_MATCH: usize = 4;
const LAST_LITERALS: usize = 5;
const MFLIMIT: usize = 12;
const MAX_OFFSET: usize = 65535;

#[inline]
fn hash4(data: &[u8], pos: usize) -> usize {
	let v = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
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

/// Compresses `src` into a raw LZ4 block.
pub fn compress_block(src: &[u8]) -> Vec<u8> {
	let n = src.len();
	let mut out = Vec::with_capacity(n + (n / 255) + 16);
	if n < MFLIMIT {
		emit_literals(&mut out, src);
		return out;
	}

	let mut table = [0u32; HASH_SIZE];
	let mut anchor = 0usize;
	let mut ip = 0usize;
	let match_limit = n - LAST_LITERALS;
	let mf_limit = n - MFLIMIT;

	while ip <= mf_limit {
		let mut candidate;
		let mut step;
		let mut search_match = 64usize;
		let mut found = false;

		while ip <= mf_limit {
			let h = hash4(src, ip);
			candidate = table[h] as usize;
			table[h] = ip as u32;
			if ip > candidate
				&& ip - candidate <= MAX_OFFSET
				&& candidate + MIN_MATCH <= n
				&& src[candidate..candidate + 4] == src[ip..ip + 4]
			{
				let lit_len = ip - anchor;
				let mut ml = MIN_MATCH;
				while ip + ml < match_limit && src[candidate + ml] == src[ip + ml] {
					ml += 1;
				}
				let token_lit = lit_len.min(15) as u8;
				let token_match = (ml - MIN_MATCH).min(15) as u8;
				out.push((token_lit << 4) | token_match);
				if lit_len >= 15 {
					write_len(&mut out, lit_len - 15);
				}
				out.extend_from_slice(&src[anchor..ip]);
				let offset = (ip - candidate) as u16;
				out.extend_from_slice(&offset.to_le_bytes());
				if ml - MIN_MATCH >= 15 {
					write_len(&mut out, ml - MIN_MATCH - 15);
				}
				ip += ml;
				anchor = ip;
				if ip > 2 && ip - 2 <= mf_limit {
					let h2 = hash4(src, ip - 2);
					table[h2] = (ip - 2) as u32;
				}
				found = true;
				break;
			}
			search_match += 1;
			step = search_match >> 6;
			ip += step;
		}
		if !found {
			break;
		}
	}

	emit_literals(&mut out, &src[anchor..]);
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

/// Decompresses a raw LZ4 block into at most `max_output_bytes`.
/// Returns `None` on malformed input or output limit overflow.
pub fn decompress_block(src: &[u8], max_output_bytes: usize) -> Option<Vec<u8>> {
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
					return None;
				}
				let b = src[ip] as usize;
				ip += 1;
				lit_len = lit_len.checked_add(b)?;
				if b != 255 {
					break;
				}
			}
		}

		let lit_end = ip.checked_add(lit_len)?;
		if lit_end > n {
			return None;
		}
		if out.len().checked_add(lit_len)? > max_output_bytes {
			return None;
		}
		out.extend_from_slice(&src[ip..lit_end]);
		ip = lit_end;

		if ip >= n {
			break;
		}

		if ip + 2 > n {
			return None;
		}
		let offset = u16::from_le_bytes([src[ip], src[ip + 1]]) as usize;
		ip += 2;
		if offset == 0 || offset > out.len() {
			return None;
		}

		let mut match_len = (token & 0x0f) as usize + MIN_MATCH;
		if (token & 0x0f) == 15 {
			loop {
				if ip >= n {
					return None;
				}
				let b = src[ip] as usize;
				ip += 1;
				match_len = match_len.checked_add(b)?;
				if b != 255 {
					break;
				}
			}
		}

		if out.len().checked_add(match_len)? > max_output_bytes {
			return None;
		}

		let start = out.len() - offset;
		if offset >= match_len {
			out.extend_from_within(start..start + match_len);
		} else {
			for i in 0..match_len {
				let byte = out[start + i];
				out.push(byte);
			}
		}
	}

	Some(out)
}
