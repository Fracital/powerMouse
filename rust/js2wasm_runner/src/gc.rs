//! Heap walker + validator for the js2wasm linear-memory heap (GC phase 1 prerequisite).
//!
//! Every heap block, whether made by `__alloc` (compiler.rs) or a host bump helper
//! (`runtime::host_bump_block`), is framed `[size|flags @ 0][ALLOC_MAGIC @ 4][payload][size|flags @ end-8]`
//! with `size` a multiple of 8 and flags in bits 0..=2 (INUSE, MARK, PINNED). The heap
//! between `HDR_HEAP_BASE` and `HDR_HEAP_PTR` is therefore walkable block by block.
//!
//! `gc_collect` is a stop-the-world, non-moving mark-sweep over that heap. Marking is
//! conservative about *what a word is* (every 4-byte word of a reachable block, of the
//! linear-memory header and of the static data is a candidate pointer; it counts only if it
//! is the exact payload address of an in-use block) and precise about *roots*. A wrong
//! guess can only keep a dead block alive, never free a live one. The one precision gain
//! is that a NaN-boxed string/bigint value (`hi` word `TAG_HI_STR`/`TAG_HI_BIGINT`) marks its
//! target without scanning it, since those hold no pointers. Block-first-word tags are never
//! trusted: an array's items block can begin with any value's low word.
//!
//! Sweep walks the heap linearly, frees every unmarked/unpinned block, coalesces adjacent
//! free blocks (larger than the exact small bins; see `gc_collect`), rebuilds the `HDR_FREE_HEAD_*` bins from scratch (same shapes `__alloc` /
//! `__free` in compiler.rs expect) and gives a free tail back to `HDR_HEAP_PTR`.

use crate::runtime::{
	ALLOC_MAGIC, BLK_FLAG_MASK, BLK_INUSE, BLK_MARK, BLK_PINNED, HDR_HEAP_BASE, HDR_HEAP_PTR,
	STATIC_DATA_START, TAG_HI_BIGINT, TAG_HI_STR,
};

const HDR_ARENA_END: usize = 36;
const HDR_ARENA_PTR: usize = 32;
const HDR_FREE_HEAD_16: usize = 40;
const HDR_FREE_HEAD_32: usize = 44;
const HDR_FREE_HEAD_64: usize = 48;
const HDR_FREE_HEAD_LARGE: usize = 52;
const HDR_FREE_HEAD_HUGE: usize = 984;
/// Linear-memory header ends here; static data starts at `STATIC_DATA_START`.
const HDR_END: usize = 1024;

/// Smallest legal block: 8 header + 16 minimum payload + 8 footer.
pub const MIN_BLOCK: usize = 32;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct HeapStats {
	pub blocks: usize,
	pub in_use_blocks: usize,
	pub free_blocks: usize,
	pub marked_blocks: usize,
	pub pinned_blocks: usize,
	pub in_use_bytes: usize,
	pub free_bytes: usize,
	pub heap_base: usize,
	pub heap_end: usize,
}

fn rd32(mem: &[u8], at: usize) -> Option<u32> {
	let b = mem.get(at..at.checked_add(4)?)?;
	Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn push_usize(out: &mut String, mut v: usize) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = 20usize;
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
}

fn push_hex(out: &mut String, mut v: u32) {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	out.push_str("0x");
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 8];
	let mut i = 8usize;
	while v > 0 {
		i -= 1;
		buf[i] = HEX[(v & 0xf) as usize];
		v >>= 4;
	}
	// SAFETY: buf[i..8] contains only lowercase ASCII hex digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..8]) });
}

fn block_err(p: usize, msg: &str) -> String {
	let mut s = String::with_capacity(8 + 20 + msg.len());
	s.push_str("block ");
	push_usize(&mut s, p);
	s.push_str(": ");
	s.push_str(msg);
	s
}

pub fn heap_bounds(mem: &[u8]) -> Result<(usize, usize), String> {
	let end = rd32(mem, HDR_HEAP_PTR).ok_or("memory too small for header")? as usize;
	let base = match rd32(mem, HDR_HEAP_BASE) {
		Some(0) | None => STATIC_DATA_START as usize,
		Some(b) => b as usize,
	};
	if base % 8 != 0 || base < STATIC_DATA_START as usize {
		let mut s = String::with_capacity(38);
		s.push_str("bad HDR_HEAP_BASE ");
		push_usize(&mut s, base);
		return Err(s);
	}
	if end < base || end > mem.len() {
		let mut s = String::with_capacity(86);
		s.push_str("HDR_HEAP_PTR ");
		push_usize(&mut s, end);
		s.push_str(" outside [");
		push_usize(&mut s, base);
		s.push_str(", ");
		push_usize(&mut s, mem.len());
		s.push(']');
		return Err(s);
	}
	Ok((base, end))
}

/// Visit every block in address order as `(header_addr, total_size, flags)`.
/// Fails on the first block that is not validly framed.
pub fn walk_heap(
	mem: &[u8],
	mut visit: impl FnMut(usize, usize, u32),
) -> Result<HeapStats, String> {
	let (base, end) = heap_bounds(mem)?;
	let mut st = HeapStats {
		heap_base: base,
		heap_end: end,
		..Default::default()
	};
	let mut p = base;
	while p < end {
		let word = rd32(mem, p).ok_or_else(|| block_err(p, "header unreadable"))?;
		let magic = rd32(mem, p + 4).ok_or_else(|| block_err(p, "magic unreadable"))?;
		if magic != ALLOC_MAGIC {
			let mut s = String::with_capacity(48);
			s.push_str("block ");
			push_usize(&mut s, p);
			s.push_str(": bad magic ");
			push_hex(&mut s, magic);
			return Err(s);
		}
		let size = (word & !BLK_FLAG_MASK) as usize;
		if size < MIN_BLOCK || size % 8 != 0 {
			let mut s = String::with_capacity(76);
			s.push_str("block ");
			push_usize(&mut s, p);
			s.push_str(": bad size ");
			push_usize(&mut s, size);
			s.push_str(" (word ");
			push_hex(&mut s, word);
			s.push(')');
			return Err(s);
		}
		let next = p
			.checked_add(size)
			.filter(|&n| n <= end)
			.ok_or_else(|| {
				let mut s = String::with_capacity(96);
				s.push_str("block ");
				push_usize(&mut s, p);
				s.push_str(": size ");
				push_usize(&mut s, size);
				s.push_str(" overruns heap end ");
				push_usize(&mut s, end);
				s
			})?;
		let foot = rd32(mem, next - 8).ok_or_else(|| block_err(p, "footer unreadable"))?;
		if (foot & !BLK_FLAG_MASK) as usize != size {
			use std::fmt::Write as _;
			let n = ((size.saturating_sub(8)) / 4).min(12);
			let mut words = String::with_capacity(n * 12);
			for i in 0..n {
				if i > 0 {
					words.push(',');
				}
				let _ = write!(words, "{:#x}", rd32(mem, p + 8 + i * 4).unwrap_or(0));
			}
			return Err(format!(
				"block {p}: footer size {} ({foot:#x}) != header size {size} ({word:#x}) words=[{words}]",
				foot & !BLK_FLAG_MASK
			));
		}
		let flags = word & BLK_FLAG_MASK;
		st.blocks += 1;
		if flags & BLK_INUSE != 0 {
			st.in_use_blocks += 1;
			st.in_use_bytes += size;
		} else {
			st.free_blocks += 1;
			st.free_bytes += size;
		}
		if flags & BLK_MARK != 0 {
			st.marked_blocks += 1;
		}
		if flags & BLK_PINNED != 0 {
			st.pinned_blocks += 1;
		}
		visit(p, size, flags);
		p = next;
	}
	debug_assert_eq!(p, end);
	Ok(st)
}

pub fn validate_heap(mem: &[u8]) -> Result<HeapStats, String> {
	walk_heap(mem, |_, _, _| {})
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct GcStats {
	pub live_blocks: usize,
	pub live_bytes: usize,
	pub freed_blocks: usize,
	pub freed_bytes: usize,
	pub freed_hist_cnt: [usize; 5],
	pub freed_hist_bytes: [usize; 5],
	pub freed_small_tags_cnt: [usize; 24],
	pub freed_small_tags_bytes: [usize; 24],
	pub heap_end_before: usize,
	pub heap_end_after: usize,
}

fn put32(mem: &mut [u8], at: usize, v: u32) {
	mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
}

struct Marker<'a> {
	mem: &'a mut [u8],
	base: usize,
	end: usize,
	/// Header address of every block, ascending.
	starts: Vec<usize>,
	work: Vec<usize>,
}

impl Marker<'_> {
	fn block_index(&self, hdr: usize) -> Option<usize> {
		self.starts.binary_search(&hdr).ok()
	}

	/// Mark the in-use block whose payload address is `p`. `scan == false` marks it
	/// without queueing its words (strings, bigints, the arena slab).
	fn mark_ptr(&mut self, p: usize, scan: bool) {
		if p % 8 != 0 || p < self.base + 8 || p >= self.end {
			return;
		}
		let hdr = p - 8;
		if self.block_index(hdr).is_none() {
			return;
		}
		let Some(word) = rd32(self.mem, hdr) else { return };
		if word & BLK_INUSE == 0 || word & BLK_MARK != 0 {
			return;
		}
		put32(self.mem, hdr, word | BLK_MARK);
		if scan {
			self.work.push(hdr);
		}
	}

	fn mark_value(&mut self, lo: u32, hi: u32) {
		self.mark_ptr(lo as usize, hi != TAG_HI_STR && hi != TAG_HI_BIGINT);
	}

	/// Scan 4-byte words in `[from, to)` as candidate (lo, next-word-hi) pairs.
	fn scan_range(&mut self, from: usize, to: usize, skip: &[(usize, usize)]) {
		let mut o = from & !3;
		while o + 4 <= to {
			if skip.iter().any(|&(a, b)| o >= a && o < b) {
				o += 4;
				continue;
			}
			let lo = rd32(self.mem, o).unwrap_or(0);
			if lo as usize >= self.base + 8 {
				let hi = rd32(self.mem, o + 4).unwrap_or(0);
				self.mark_value(lo, hi);
			}
			o += 4;
		}
	}

	fn drain(&mut self) {
		while let Some(hdr) = self.work.pop() {
			let size = (rd32(self.mem, hdr).unwrap_or(0) & !BLK_FLAG_MASK) as usize;
			self.scan_range(hdr + 8, hdr + size - 8, &[]);
		}
	}
}

/// Link the free block at `hdr` (size `total`) into the bin `__alloc` will look in.
fn bin_insert(mem: &mut [u8], hdr: usize, total: usize) {
	let payload = hdr + 8;
	let rd = |mem: &[u8], at| rd32(mem, at).unwrap_or(0);
	match total {
		32 | 48 | 80 => {
			let head = match total {
				32 => HDR_FREE_HEAD_16,
				48 => HDR_FREE_HEAD_32,
				_ => HDR_FREE_HEAD_64,
			};
			let old = rd(mem, head);
			put32(mem, payload, old);
			put32(mem, head, payload as u32);
		}
		t if t > 80 => {
			let head = if t >= 4096 { HDR_FREE_HEAD_HUGE } else { HDR_FREE_HEAD_LARGE };
			let old = rd(mem, head);
			put32(mem, payload, old);
			put32(mem, payload + 4, 0);
			if old != 0 {
				put32(mem, old as usize + 4, payload as u32);
			}
			put32(mem, head, payload as u32);
		}
		// 40/56/64/72: no bin serves them; they stay free and merge on the next cycle.
		_ => {}
	}
}

/// Take a block of `payload` bytes (already in `__alloc`'s buckets: 16/32/64 or a multiple
/// of 8 above) off the free lists the way `__alloc` would: the exact small bin, or a
/// first-fit (64 nodes) in the large/huge list with the same split rule. Returns the
/// zeroed payload address, or `None` when the caller must bump the heap.
pub fn free_list_alloc(mem: &mut [u8], payload: usize) -> Option<usize> {
	let rd = |mem: &[u8], at: usize| rd32(mem, at).map(|v| v as usize);
	if payload <= 64 {
		let head = match payload {
			16 => HDR_FREE_HEAD_16,
			32 => HDR_FREE_HEAD_32,
			64 => HDR_FREE_HEAD_64,
			_ => return None,
		};
		if let Some(p) = rd(mem, head)
			&& p != 0
		{
			let next = rd(mem, p)?;
			let total = payload + 16;
			let word = (total as u32) | BLK_INUSE;
			put32(mem, head, next as u32);
			put32(mem, p - 8, word);
			put32(mem, p - 8 + total - 8, word);
			mem[p..p + payload].fill(0);
			return Some(p);
		}
		// Small bin empty: fall through to split from LARGE/HUGE instead of bumping.
	}
	let total = payload + 16;
	let bins: &[usize] = if total >= 4096 {
		&[HDR_FREE_HEAD_HUGE]
	} else {
		&[HDR_FREE_HEAD_LARGE, HDR_FREE_HEAD_HUGE]
	};
	for &head in bins {
		let mut cur = match rd(mem, head) {
			Some(v) => v,
			None => return None,
		};
		for _ in 0..64 {
			if cur == 0 {
				break;
			}
			let blk = rd(mem, cur - 8)? & !(BLK_FLAG_MASK as usize);
			if blk >= total {
				let (next, prev) = (rd(mem, cur)?, rd(mem, cur + 4)?);
				if prev == 0 {
					put32(mem, head, next as u32);
				} else {
					put32(mem, prev, next as u32);
				}
				if next != 0 {
					put32(mem, next + 4, prev as u32);
				}
				let hdr = cur - 8;
				let mut taken = blk;
				if blk - total >= 96 {
					taken = total;
					let rem = blk - total;
					let rem_hdr = hdr + total;
					put32(mem, rem_hdr, rem as u32);
					put32(mem, rem_hdr + 4, ALLOC_MAGIC);
					put32(mem, rem_hdr + rem - 8, rem as u32);
					bin_insert(mem, rem_hdr, rem);
				}
				let word = (taken as u32) | BLK_INUSE;
				put32(mem, hdr, word);
				put32(mem, hdr + taken - 8, word);
				mem[cur..hdr + taken - 8].fill(0);
				return Some(cur);
			}
			cur = rd(mem, cur)?;
		}
	}
	None
}

/// Bytes in the free blocks on the five free lists. A list walk stops at 8192 blocks
/// (a list that long counts as ample room), and a damaged list ends the walk.
pub fn free_list_bytes(mem: &[u8]) -> usize {
	let mut sum = 0usize;
	for head in [
		HDR_FREE_HEAD_16,
		HDR_FREE_HEAD_32,
		HDR_FREE_HEAD_64,
		HDR_FREE_HEAD_LARGE,
		HDR_FREE_HEAD_HUGE,
	] {
		let mut cur = rd32(mem, head).unwrap_or(0) as usize;
		for _ in 0..8192 {
			if cur < 8 {
				break;
			}
			let Some(w) = rd32(mem, cur - 8) else { break };
			sum += (w & !BLK_FLAG_MASK) as usize;
			cur = rd32(mem, cur).unwrap_or(0) as usize;
		}
	}
	sum
}

/// Stop-the-world mark-sweep of the heap in `mem`. `extra_roots` are host-held NaN-boxed
/// values (`HostState.globals`, `gc_roots`, ...). On `Err` (malformed heap) nothing was
/// modified.
pub fn gc_collect(mem: &mut [u8], extra_roots: &[i64]) -> Result<GcStats, String> {
	gc_collect_with_stack(mem, extra_roots, &[])
}

/// Like `gc_collect`, but also conservatively scans `stack_bytes` (aligned 32-bit words
/// from an active coroutine/native stack) and scans the active arena slab when non-empty.
pub fn gc_collect_with_stack(
	mem: &mut [u8],
	extra_roots: &[i64],
	stack_bytes: &[u8],
) -> Result<GcStats, String> {
	let mut blocks: Vec<(usize, usize, u32)> = Vec::new();
	let pre = walk_heap(mem, |p, sz, fl| blocks.push((p, sz, fl)))?;
	let (base, end) = (pre.heap_base, pre.heap_end);

	let mut m = Marker {
		mem: &mut *mem,
		base,
		end,
		starts: blocks.iter().map(|b| b.0).collect(),
		work: Vec::new(),
	};

	// Roots: pinned blocks, header, static data, host values.
	for &(hdr, _, fl) in &blocks {
		if fl & BLK_INUSE != 0 && fl & BLK_PINNED != 0 && fl & BLK_MARK == 0 {
			m.mark_ptr(hdr + 8, true);
		}
	}
	// Arena slab: pinned; scan its contents during mid-turn GC so live arena
	// lexical envs retain all heap blocks they reference.
	let arena_end = rd32(m.mem, HDR_ARENA_END).unwrap_or(0) as usize;
	if arena_end > base + 8 && arena_end <= end {
		let i = m.starts.partition_point(|&h| h < arena_end).saturating_sub(1);
		let hdr = m.starts[i];
		m.mark_ptr(hdr + 8, !stack_bytes.is_empty());
	}
	m.scan_range(
		4,
		HDR_END,
		&[
			(HDR_ARENA_PTR, HDR_FREE_HEAD_LARGE + 4),
			(HDR_FREE_HEAD_HUGE, HDR_FREE_HEAD_HUGE + 4),
			(HDR_HEAP_BASE, HDR_HEAP_BASE + 4),
		],
	);
	if base > STATIC_DATA_START as usize {
		m.scan_range(STATIC_DATA_START as usize, base, &[]);
	}
	for &v in extra_roots {
		m.mark_value(v as u32, ((v as u64) >> 32) as u32);
	}
	if !stack_bytes.is_empty() {
		for chunk in stack_bytes.chunks_exact(4) {
			let w = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as usize;
			if w >= base + 8 && w < end {
				m.mark_ptr(w, true);
			}
		}
	}
	m.drain();
	drop(m);

	// Sweep.
	for h in [
		HDR_FREE_HEAD_16,
		HDR_FREE_HEAD_32,
		HDR_FREE_HEAD_64,
		HDR_FREE_HEAD_LARGE,
		HDR_FREE_HEAD_HUGE,
	] {
		put32(mem, h, 0);
	}
	let mut st = GcStats {
		heap_end_before: end,
		..Default::default()
	};
	let mut run: Option<(usize, usize)> = None; // (start, total)
	let flush = |mem: &mut [u8], run: &mut Option<(usize, usize)>| {
		if let Some((hdr, total)) = run.take() {
			let w = total as u32;
			put32(mem, hdr, w);
			put32(mem, hdr + 4, ALLOC_MAGIC);
			put32(mem, hdr + total - 8, w);
			let fill = if cfg!(debug_assertions) { 0xDD } else { 0 };
			mem[hdr + 8..hdr + total - 8].fill(fill);
			bin_insert(mem, hdr, total);
		}
	};
	// Coalesce all adjacent free blocks (including 32/48/80-byte small blocks) so dead
	// runs merge into `LARGE`/`HUGE` blocks; `__alloc` and `free_list_alloc` already fall
	// through to `LARGE`/`HUGE` and split blocks with remainder >= 96 for small requests.
	let is_live = |mem: &[u8], hdr: usize| {
		let fl = rd32(mem, hdr).unwrap_or(0) & BLK_FLAG_MASK;
		fl & BLK_INUSE != 0 && fl & (BLK_MARK | BLK_PINNED) != 0
	};
	let tail_from = blocks
		.iter()
		.rposition(|&(hdr, _, _)| is_live(mem, hdr))
		.map_or(0, |i| i + 1);
	for (i, &(hdr, size, fl0)) in blocks.iter().enumerate() {
		if i < tail_from && is_live(mem, hdr) {
			flush(mem, &mut run);
			let fl = rd32(mem, hdr).unwrap_or(0) & BLK_FLAG_MASK;
			put32(mem, hdr, (size as u32) | (fl & !BLK_MARK));
			st.live_blocks += 1;
			st.live_bytes += size;
			continue;
		}
		if fl0 & BLK_INUSE != 0 {
			st.freed_blocks += 1;
			st.freed_bytes += size;
			let bi = if size <= 80 {
				0
			} else if size <= 512 {
				1
			} else if size < 4096 {
				2
			} else if size <= 65536 {
				3
			} else {
				4
			};
			st.freed_hist_cnt[bi] += 1;
			st.freed_hist_bytes[bi] += size;
			if bi <= 1 && hdr + 12 <= mem.len() {
				let tag = u32::from_le_bytes(mem[hdr + 8..hdr + 12].try_into().unwrap_or([0; 4])) as usize;
				let ti = if tag < 23 { tag } else { 23 };
				st.freed_small_tags_cnt[ti] += 1;
				st.freed_small_tags_bytes[ti] += size;
			}
		}
		if i >= tail_from {
			continue;
		}
		run = match run {
			Some((s, t)) => Some((s, t + size)),
			None => Some((hdr, size)),
		};
	}
	flush(mem, &mut run);
	// Sort `HDR_FREE_HEAD_HUGE` descending by size so multi-MB coalesced runs sit at
	// the head within `__alloc`'s 64-node scan window. List nodes store payload ptrs
	// (`hdr + 8`): size is at `ptr - 8`, `next` at `ptr + 0`, `prev` at `ptr + 4`.
	let mut huge_blocks: Vec<(usize, usize)> = Vec::new();
	let mut cur = rd32(mem, HDR_FREE_HEAD_HUGE).unwrap_or(0) as usize;
	while cur != 0 {
		let next = rd32(mem, cur).unwrap_or(0) as usize;
		let sz = (rd32(mem, cur - 8).unwrap_or(0) & !BLK_FLAG_MASK) as usize;
		huge_blocks.push((sz, cur));
		cur = next;
	}
	if huge_blocks.len() > 1 {
		huge_blocks.sort_unstable_by(|a, b| b.0.cmp(&a.0));
		let mut next_ptr = 0u32;
		for &(_, ptr) in huge_blocks.iter().rev() {
			put32(mem, ptr, next_ptr);
			put32(mem, ptr + 4, 0);
			if next_ptr != 0 {
				put32(mem, next_ptr as usize + 4, ptr as u32);
			}
			next_ptr = ptr as u32;
		}
		put32(mem, HDR_FREE_HEAD_HUGE, next_ptr);
	}
	let mut new_end = end;
	if tail_from < blocks.len() {
		// Free tail: hand it back to the bump pointer, zeroed like fresh memory.
		let hdr = blocks[tail_from].0;
		mem[hdr..end].fill(0);
		new_end = hdr;
		put32(mem, HDR_HEAP_PTR, hdr as u32);
	}
	st.heap_end_after = new_end;
	Ok(st)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::Js2wasmSession;
	use crate::runtime::{
		alloc_js_arr, alloc_js_obj, alloc_js_str, alloc_js_uint8array, VAL_UNDEF,
	};

	fn session() -> Js2wasmSession {
		Js2wasmSession::new(None, None, std::ptr::null_mut())
	}

	#[test]
	fn gc_walk_test_js_and_host_blocks() {
		let mut s = session();
		s.eval(
			r#"
			const objs = [];
			for (let i = 0; i < 50; i++) {
				objs.push({ a: i, b: 'str' + i, c: [i, i + 1, 'x' + i] });
			}
			const adders = [];
			for (let i = 0; i < 20; i++) adders.push((x) => x + i + objs.length);
			globalThis.big = 'abc'.repeat(500) + objs.length;
			globalThis.u8 = new Uint8Array([1, 2, 3, 4, 5]);
			globalThis.buf = new ArrayBuffer(100);
			globalThis.p = new Promise((res) => res(adders[3](1)));
			globalThis.p2 = Promise.resolve(7).then((v) => ({ v }));
			function hostEcho(a) { return a; }
			globalThis.hostEcho = hostEcho;
			"#,
			"gc_walk.js",
		)
		.expect("eval");
		s.drain_promises();
		let js_stats = validate_heap(&s.host.mem_backing).expect("js heap walkable");
		assert!(js_stats.blocks > 200, "{js_stats:?}");

		// Host-allocated blocks.
		let vm: *mut crate::VmContext = &mut *s.vmctx;
		let before = js_stats.blocks;
		unsafe {
			let st = alloc_js_str(vm, "host string").unwrap();
			let _ = alloc_js_str(vm, "").unwrap();
			let _ = alloc_js_uint8array(vm, &[9, 8, 7, 6, 5, 4, 3, 2, 1]).unwrap();
			let _ = alloc_js_uint8array(vm, &[]).unwrap();
			let _ = alloc_js_arr(vm, &[st, VAL_UNDEF]).unwrap();
			let _ = alloc_js_obj(vm, &[("k".into(), st), ("longer_key".into(), VAL_UNDEF)]).unwrap();
			let (_, _ab) = crate::wasm_engine::alloc_js_arraybuf(vm, &[1, 2, 3]).unwrap();
			let _ = crate::wasm_engine::alloc_js_arraybuf(vm, &vec![7u8; 70_000]).unwrap();
		}
		let st = validate_heap(&s.host.mem_backing).expect("mixed heap walkable");
		assert!(st.blocks >= before + 15, "{st:?} vs {before}");
		assert_eq!(st.free_blocks + st.in_use_blocks, st.blocks);

		// JS keeps running after host allocs, and via JSON-arg host allocation.
		let r = s
			.call_global("hostEcho", r#"["three-host-string"]"#)
			.expect("call");
		assert!(r.contains("three-host-string"), "{r}");
		let st2 = validate_heap(&s.host.mem_backing).expect("post-call heap walkable");
		assert!(st2.blocks >= st.blocks);

		// Walker covers heap exactly to HDR_HEAP_PTR.
		let mut last_end = st2.heap_base;
		walk_heap(&s.host.mem_backing, |p, sz, _| {
			assert_eq!(p, last_end);
			last_end = p + sz;
		})
		.unwrap();
		assert_eq!(last_end, st2.heap_end);
	}

	#[test]
	fn gc_walk_detects_corruption() {
		let mut s = session();
		s.eval("globalThis.o = {a: 1, b: [1,2,3]};", "c.js").unwrap();
		let mut mem = s.host.mem_backing.clone();
		let st = validate_heap(&mem).unwrap();
		mem[st.heap_base + 4] ^= 0xff;
		assert!(validate_heap(&mem).unwrap_err().contains("bad magic"));
	}

	#[test]
	fn gc_roots_pin_unpin() {
		let mut s = session();
		s.host.pin_gc_root(5);
		s.host.pin_gc_root(5);
		assert!(s.host.unpin_gc_root(5));
		assert!(s.host.unpin_gc_root(5));
		assert!(!s.host.unpin_gc_root(5));
	}

	/// One of each heap shape, kept only through `globalThis`, with garbage of each kind
	/// allocated around it: Obj, Arr, Str, Closure, Env, Map, Set, Promise, RegExp,
	/// ArrayBuffer, TypedArray, Proxy.
	const SHAPES_JS: &str = r#"
		function junk(n) {
			let last;
			for (let i = 0; i < n; i++) {
				last = { j: i, s: 'junk' + i, a: [i, i + 1, { d: i }], m: new Map([[i, 'v' + i]]), f: () => i };
			}
			return last.j;
		}
		junk(300);
		function mkCounter() { let n = 10; return () => ++n; }
		globalThis.keepObj = { a: 1, b: 'two', nested: { c: [1, 2, { d: 'deep' }] } };
		globalThis.keepArr = [1, 'x' + 5, [2, 3], { k: 'v' }];
		globalThis.keepStr = 'long-string-'.repeat(40) + 'end';
		globalThis.keepEnv = mkCounter();
		globalThis.keepClosure = (x) => x + keepObj.a + keepArr.length;
		globalThis.keepMap = new Map([['k1', { v: 1 }], ['k2', [2, 3]]]);
		globalThis.keepSet = new Set(['s1', { o: 2 }, [3]]);
		globalThis.keepProm = Promise.resolve({ p: 'resolved' }).then((v) => ({ then: v.p }));
		globalThis.keepRe = /(a+)(b)?/;
		globalThis.keepBuf = new ArrayBuffer(64);
		new Uint8Array(keepBuf)[7] = 77;
		globalThis.keepTA = new Uint8Array(keepBuf, 4, 8);
		globalThis.keepF64 = new Float64Array([1.5, 2.5, 3.5]);
		globalThis.keepProxy = new Proxy({ target: 'tv' }, { get(t, k) { return k in t ? t[k] : 'trapped:' + String(k); } });
		junk(300);
		globalThis.check = function () {
			junk(50);
			const re = keepRe.exec('xaab');
			const out = [
				keepObj.nested.c[2].d,
				keepArr[2][1] + keepArr[3].k + keepArr[1],
				keepStr.length + keepStr.slice(-3),
				keepEnv() + keepEnv(),
				keepClosure(1),
				keepMap.get('k1').v + keepMap.get('k2')[1],
				keepSet.has('s1') + ':' + keepSet.size,
				re[1] + re.index,
				keepBuf.byteLength + ':' + new Uint8Array(keepBuf)[7] + ':' + keepTA[3] + ':' + keepTA.length,
				keepF64[2],
				keepProxy.target + keepProxy.zzz,
			];
			return out.join('|');
		};
		"#;

	/// `check()` results of a session that never collects (the engine's own arithmetic/regexp
	/// quirks are part of the expectation, so GC runs are compared with it, not a literal).
	fn reference_checks(n: usize) -> Vec<String> {
		let mut r = session();
		r.gc.enabled = false;
		r.eval(SHAPES_JS, "gc_ref.js").expect("eval");
		r.drain_promises();
		(0..n).map(|_| shapes_check(&mut r)).collect()
	}

	fn shapes_check(s: &mut Js2wasmSession) -> String {
		let r = s.call_global("check", "[]").expect("check");
		r.trim().trim_matches('"').to_owned()
	}

	#[test]
	fn gc_collect_keeps_every_heap_shape() {
		let mut s = session();
		s.eval(SHAPES_JS, "gc_shapes.js").expect("eval");
		s.drain_promises();
		let before = validate_heap(&s.host.mem_backing).unwrap();
		let st = s.gc_collect().expect("collect");
		let after = validate_heap(&s.host.mem_backing).expect("heap walkable after gc");
		assert!(st.freed_blocks > 500, "{st:?}");
		assert!(after.in_use_bytes < before.in_use_bytes / 2, "{before:?} {after:?}");
		assert_eq!(after.marked_blocks, 0, "marks cleared");
		// Run the live graph, allocate over the freed space, collect again, run again.
		let want = reference_checks(2);
		assert!(want[0].starts_with("deep|"), "{want:?}");
		assert_eq!(shapes_check(&mut s), want[0], "after 1st gc");
		for _ in 0..3 {
			s.eval("junk(200);", "gc_more.js").unwrap();
			s.gc_collect().unwrap();
			validate_heap(&s.host.mem_backing).unwrap();
		}
		assert_eq!(shapes_check(&mut s), want[1], "after more gcs");
	}

	#[test]
	fn gc_collect_free_lists_rebuilt_and_reused() {
		let mut s = session();
		s.eval("globalThis.keep = {a: [1,2,3]};", "k.js").unwrap();
		s.eval(
			"for (let i = 0; i < 2000; i++) { globalThis.t = {i, s: 'x' + i, a: [i]}; }",
			"g.js",
		)
		.unwrap();
		let hp = |s: &Js2wasmSession| rd32(&s.host.mem_backing, HDR_HEAP_PTR).unwrap() as usize;
		let peak = hp(&s);
		let st = s.gc_collect().unwrap();
		assert!(st.heap_end_after <= peak);
		validate_heap(&s.host.mem_backing).unwrap();
		// Every free block the walker sees is on exactly one list or is an unlisted odd size.
		let mem = &s.host.mem_backing;
		let mut listed = 0usize;
		for head in [40, 44, 48, 52, 984] {
			let mut p = rd32(mem, head).unwrap() as usize;
			let mut guard = 0;
			while p != 0 {
				let sz = rd32(mem, p - 8).unwrap();
				assert_eq!(sz & 7, 0, "list node {p} is free");
				listed += 1;
				p = rd32(mem, p).unwrap() as usize;
				guard += 1;
				assert!(guard < 1_000_000);
			}
		}
		let free_blocks = validate_heap(mem).unwrap().free_blocks;
		assert!(listed <= free_blocks);
		// New allocations reuse it instead of growing.
		let after_gc = hp(&s);
		s.eval(
			"for (let i = 0; i < 200; i++) { globalThis.t2 = {i, a: [i, i]}; }",
			"h.js",
		)
		.unwrap();
		validate_heap(&s.host.mem_backing).unwrap();
		assert!(hp(&s) <= after_gc + 64 * 1024, "grew {} -> {}", after_gc, hp(&s));
	}

	#[test]
	fn gc_heap_ptr_plateaus_over_100k_allocations() {
		let mut s = session();
		s.eval(
			r#"
			globalThis.live = { n: 0, keep: [] };
			globalThis.churn = function () {
				let last;
				for (let i = 0; i < 100; i++) {
					last = { i, s: 'v' + i, a: [i, i * 2, { z: i }] };
				}
				live.n++;
				if (live.keep.length < 8) live.keep.push(last);
				return live.n;
			};
			"#,
			"plateau.js",
		)
		.unwrap();
		let mut ends = Vec::new();
		// 1000 turns x 100 iterations x 4 allocations each > 100k objects.
		for turn in 0..1000 {
			s.call_global("churn", "[]").unwrap();
			if turn % 25 == 24 {
				let st = s.gc_collect().unwrap();
				ends.push(st.heap_end_after);
			}
		}
		validate_heap(&s.host.mem_backing).unwrap();
		assert_eq!(ends.len(), 40);
		// The end after a collection depends on whether a live block sits at the heap top,
		// so compare the peaks: the second half must not rise above the first.
		let early = *ends[..10].iter().max().unwrap();
		let late = *ends[10..].iter().max().unwrap();
		assert!(late <= early + 4096, "heap_ptr kept growing: {ends:?}");
		assert!(ends.iter().all(|&e| e < 2 << 20), "{ends:?}");
		let r = s.call_global("churn", "[]").unwrap();
		assert!(r.contains("1001"), "{r}");
	}

	#[test]
	fn gc_async_turns_collect_after_coroutines_settle() {
		let mut s = session();
		s.gc.threshold = 64 * 1024;
		s.eval(
			r#"
			globalThis.keep = [];
			globalThis.turn = async function (n) {
				let last;
				for (let i = 0; i < 50; i++) {
					await null;
					last = { i, s: 'v' + n + ':' + i, a: [i, { z: i }] };
				}
				if (keep.length < 4) keep.push(last);
				return n;
			};
			"#,
			"async_gc.js",
		)
		.unwrap();
		let mut ends = Vec::new();
		for round in 0..60 {
			s.call_global_coro("turn", &format!("[{round}]"));
			for _ in 0..200 {
				s.step_coros();
				if s.scheduler.active_count() == 0 {
					break;
				}
			}
			assert_eq!(s.scheduler.active_count(), 0, "round {round} settled");
			s.drain_promises();
			ends.push(rd32(&s.host.mem_backing, HDR_HEAP_PTR).unwrap() as usize);
		}
		// The heap end plateaus: collections fill the holes below it before it moves, so the
		// last two thirds of the rounds do not end above the first third by more than a step.
		let early = *ends[..20].iter().max().unwrap();
		let late = *ends[20..].iter().max().unwrap();
		if !s.gc.stress {
			assert!(late <= early + 64 * 1024, "heap_end kept ratcheting: {ends:?}");
		}
		assert!(s.gc_runs() > 0, "no collection ran after coroutines settled");
		validate_heap(&s.host.mem_backing).unwrap();
		// One more turn with the policy off, so the explicit collection below has garbage
		// to reclaim even when a policy collection ran just before it.
		let policy = s.gc.enabled;
		s.gc.enabled = false;
		s.call_global_coro("turn", "[999]");
		for _ in 0..200 {
			s.step_coros();
			if s.scheduler.active_count() == 0 {
				break;
			}
		}
		s.drain_promises();
		s.gc.enabled = policy;
		let st = s.gc_collect().unwrap();
		// Everything the settled turns allocated is garbage: the survivors are the few
		// objects `keep` holds, so live bytes stay tiny while GC reclaims the rest.
		assert!(st.live_bytes < 8 * 1024, "{st:?}");
		if !s.gc.stress {
			assert!(st.freed_bytes > 8 * st.live_bytes, "{st:?}");
		}
		assert!(s.gc_runs() >= 4 || s.gc.stress, "policy GC ran only {} times", s.gc_runs());
		// Collections between async turns must not wedge the session: more turns still run.
		s.call_global_coro("turn", "[1000]");
		for _ in 0..200 {
			s.step_coros();
			if s.scheduler.active_count() == 0 {
				break;
			}
		}
		assert_eq!(s.scheduler.active_count(), 0);
		s.drain_promises();
		validate_heap(&s.host.mem_backing).unwrap();
	}

	#[test]
	fn gc_roots_pin_survives_collection() {
		let mut s = session();
		let vm: *mut crate::VmContext = &mut *s.vmctx;
		let (a, b) = unsafe {
			let st = alloc_js_str(vm, "host pinned string").unwrap();
			let arr = alloc_js_arr(vm, &[st, VAL_UNDEF]).unwrap();
			let obj = alloc_js_obj(vm, &[("k".into(), arr)]).unwrap();
			let dead = alloc_js_arr(vm, &[VAL_UNDEF; 3]).unwrap();
			let _ = dead;
			(obj, alloc_js_str(vm, "unpinned").unwrap())
		};
		s.host.pin_gc_root(a);
		let st = s.gc_collect().unwrap();
		assert!(st.freed_blocks >= 3, "{st:?}");
		let inuse = |s: &Js2wasmSession, v: i64| {
			let hdr = (v as u32 as usize) - 8;
			rd32(&s.host.mem_backing, hdr).unwrap() & BLK_INUSE != 0
				&& rd32(&s.host.mem_backing, hdr + 4) == Some(ALLOC_MAGIC)
		};
		assert!(inuse(&s, a));
		let arr_ptr = rd32(&s.host.mem_backing, a as u32 as usize + 12).unwrap();
		let _ = (arr_ptr, b);
		s.host.unpin_gc_root(a);
		let st2 = s.gc_collect().unwrap();
		assert!(st2.freed_blocks >= 3, "{st2:?}");
		validate_heap(&s.host.mem_backing).unwrap();
	}

	#[test]
	fn gc_collect_rejects_corrupt_heap_without_touching_it() {
		let mut s = session();
		s.eval("globalThis.o = {a: 1};", "c.js").unwrap();
		let st = validate_heap(&s.host.mem_backing).unwrap();
		s.host.mem_backing[st.heap_base + 4] ^= 0xff;
		let snap = s.host.mem_backing.clone();
		assert!(s.gc_collect().is_err());
		assert_eq!(snap, s.host.mem_backing);
	}

	#[test]
	fn gc_stress_policy_collects_every_drain() {
		let mut s = session();
		s.gc.stress = true;
		s.eval(SHAPES_JS, "gc_stress.js").unwrap();
		let runs0 = s.gc_runs();
		assert!(runs0 >= 1, "eval's drain collected");
		assert_eq!(shapes_check(&mut s), reference_checks(1)[0]);
		assert!(s.gc_runs() > runs0);
		let mut off = session();
		off.gc.enabled = false;
		off.gc.stress = true;
		off.eval("globalThis.x = {a: 1};", "off.js").unwrap();
		assert_eq!(off.gc_runs(), 0);
	}

	#[test]
	fn symbol_key_map_does_not_corrupt_symbol_prototype_heap_block() {
		// Order 1: initialize Symbol.prototype first, then insert >16 Symbol keys
		// (triggers fn_map_rehash on BUILTIN_SLOT_SYMBOL_KEY_MAP, which previously
		// collided with PROTO_SLOT_SYMBOL=58 and overwrote Symbol.prototype's 48B footer).
		let mut s1 = session();
		let rc1 = s1
			.eval(
				r#"
				const sp = Symbol.prototype;
				const o = {};
				const syms = [];
				for (let i = 0; i < 32; i++) {
					const k = Symbol("k" + i);
					syms.push(k);
					o[k] = i;
				}
				const protoOk = Object.getPrototypeOf(syms[0]) === sp;
				const descOk = typeof sp.toString === "function" && o[syms[31]] === 31;
				console.log(protoOk + "|" + descOk);
				"#,
				"sym_proto_first.js",
			)
			.unwrap();
		assert_eq!(rc1, 0, "error: {:?}", s1.take_error());
		assert_eq!(s1.take_logs(), vec!["true|true"]);
		validate_heap(&s1.host.mem_backing).unwrap();
		s1.gc_collect().unwrap();

		// Order 2: insert >16 Symbol keys first, then access Symbol.prototype properties
		// (previously fn_obj_find_slot read HEAP_TAG_MAP's entries pointer as ht_ptr and trapped OOB).
		let mut s2 = session();
		let rc2 = s2
			.eval(
				r#"
				const o = {};
				const syms = [];
				for (let i = 0; i < 32; i++) {
					const k = Symbol("m" + i);
					syms.push(k);
					o[k] = i * 2;
				}
				const sp = Symbol.prototype;
				sp.customProp = "ok";
				const ok = syms[0].customProp === "ok" && o[syms[31]] === 62;
				console.log(String(ok));
				"#,
				"sym_keys_first.js",
			)
			.unwrap();
		assert_eq!(rc2, 0, "error: {:?}", s2.take_error());
		assert_eq!(s2.take_logs(), vec!["true"]);
		validate_heap(&s2.host.mem_backing).unwrap();
		s2.gc_collect().unwrap();
	}
}
