//! Heap walker + validator for the js2wasm linear-memory heap (GC phase 1 prerequisite).
//!
//! Every heap block, whether made by `__alloc` (compiler.rs) or a host bump helper
//! (`runtime::host_bump_block`), is framed `[size|flags @ 0][ALLOC_MAGIC @ 4][payload][size|flags @ end-8]`
//! with `size` a multiple of 8 and flags in bits 0..=2 (INUSE, MARK, PINNED). The heap
//! between `HDR_HEAP_BASE` and `HDR_HEAP_PTR` is therefore walkable block by block.
//! Nothing here frees or moves anything and no collection is triggered.

use crate::runtime::{
	ALLOC_MAGIC, BLK_FLAG_MASK, BLK_INUSE, BLK_MARK, BLK_PINNED, HDR_HEAP_BASE, HDR_HEAP_PTR,
	STATIC_DATA_START,
};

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

pub fn heap_bounds(mem: &[u8]) -> Result<(usize, usize), String> {
	let end = rd32(mem, HDR_HEAP_PTR).ok_or("memory too small for header")? as usize;
	let base = match rd32(mem, HDR_HEAP_BASE) {
		Some(0) | None => STATIC_DATA_START as usize,
		Some(b) => b as usize,
	};
	if base % 8 != 0 || base < STATIC_DATA_START as usize {
		return Err(format!("bad HDR_HEAP_BASE {base}"));
	}
	if end < base || end > mem.len() {
		return Err(format!("HDR_HEAP_PTR {end} outside [{base}, {}]", mem.len()));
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
		let word = rd32(mem, p).ok_or_else(|| format!("block {p}: header unreadable"))?;
		let magic = rd32(mem, p + 4).ok_or_else(|| format!("block {p}: magic unreadable"))?;
		if magic != ALLOC_MAGIC {
			return Err(format!("block {p}: bad magic {magic:#x}"));
		}
		let size = (word & !BLK_FLAG_MASK) as usize;
		if size < MIN_BLOCK || size % 8 != 0 {
			return Err(format!("block {p}: bad size {size} (word {word:#x})"));
		}
		let next = p
			.checked_add(size)
			.filter(|&n| n <= end)
			.ok_or_else(|| format!("block {p}: size {size} overruns heap end {end}"))?;
		let foot = rd32(mem, next - 8).ok_or_else(|| format!("block {p}: footer unreadable"))?;
		if (foot & !BLK_FLAG_MASK) as usize != size {
			return Err(format!(
				"block {p}: footer size {} != header size {size}",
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
}
