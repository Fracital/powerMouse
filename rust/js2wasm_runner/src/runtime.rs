//! Host runtime state, linear memory, NaN-boxed value decoders, host binding
//! table, and extern "C" import callbacks wired into Cranelift-JITted `js2wasm` modules.

use std::collections::HashMap;
use std::ffi::c_void;
use std::fmt::Write as _;
use std::mem::offset_of;
use std::sync::atomic::{AtomicI32, Ordering};

pub const WASM_PAGE_SIZE: usize = 65_536;
pub const STATIC_DATA_START: u32 = 1024;
pub const HDR_HEAP_PTR: usize = 0;
pub const HDR_GLOBAL_ENV: usize = 4;
pub const HDR_THIS_VAL: usize = 24;
pub const HEAP_TAG_STR: u32 = 1;
pub const HEAP_TAG_OBJ: u32 = 4;
pub const HEAP_TAG_ARR: u32 = 5;
pub const HEAP_TAG_ARRAYBUF: u32 = 7;
pub const HEAP_TAG_TA: u32 = 8;

/// Trap code written by `Js2wasmSession::terminate` to abort an in-flight loop.
pub const TRAP_TERMINATED: i32 = 99;

// NaN-boxed 64-bit value tags matching rust/js2wasm/src/compiler.rs
pub const TAG_HI_UNDEF: u32 = 0xfff8_0001;
pub const TAG_HI_NULL: u32 = 0xfff8_0002;
pub const TAG_HI_BOOL: u32 = 0xfff8_0003;
pub const TAG_HI_STR: u32 = 0xfff8_0004;
pub const TAG_HI_OBJ: u32 = 0xfff8_0005;
pub const TAG_HI_ARR: u32 = 0xfff8_0006;
pub const TAG_HI_CLOSURE: u32 = 0xfff8_0007;
pub const TAG_HI_DOM: u32 = 0xfff8_0008;
pub const TAG_HI_BIGINT: u32 = 0xfff8_0009;
pub const TAG_HI_ARRAYBUF: u32 = 0xfff8_000a;
pub const TAG_HI_TA: u32 = 0xfff8_000b;

pub const VAL_UNDEF: i64 = 0xfff8_0001_0000_0000_u64 as i64;
pub const VAL_NULL: i64 = 0xfff8_0002_0000_0000_u64 as i64;
pub const VAL_FALSE: i64 = 0xfff8_0003_0000_0000_u64 as i64;
pub const VAL_TRUE: i64 = 0xfff8_0003_0000_0001_u64 as i64;

/// C callback signature for `send_cb` passed to `js2wasm_session_create`.
pub type SessionSendCb = unsafe extern "C" fn(user_data: *mut c_void, ptr: *const u8, len: usize);

/// C callback signature for `log_cb` passed to `js2wasm_session_create`.
pub type SessionLogCb =
	unsafe extern "C" fn(user_data: *mut c_void, level: i32, ptr: *const u8, len: usize);

/// Generic C callback signature for `__rw_*` host bindings.
///
/// Arguments are UTF-8 JSON strings representing JS args 0 and 1.
/// On return `0`, `*out_json` / `*out_len` may contain a UTF-8 JSON return value
/// (released via `Js2wasmHostBindings::free_buf` if non-null).
pub type RwCallFn = unsafe extern "C" fn(
	user_data: *mut c_void,
	arg0_json: *const u8,
	arg0_len: usize,
	arg1_json: *const u8,
	arg1_len: usize,
	out_json: *mut *mut u8,
	out_len: *mut usize,
) -> i32;

pub type RwFreeBufFn = unsafe extern "C" fn(ptr: *mut u8, len: usize);

/// N-argument JSON callback signature for host calls (`env::global_call` with N args).
///
/// `args_json` is a UTF-8 JSON array of encoded argument values (`["a",1,true,...]`).
/// On return `0`, `*out_json` / `*out_len` may contain a UTF-8 JSON return value
/// (released via `Js2wasmHostBindings::free_buf` if non-null).
pub type RwCallArgsFn = unsafe extern "C" fn(
	user_data: *mut c_void,
	name_ptr: *const u8,
	name_len: usize,
	args_json: *const u8,
	args_len: usize,
	out_json: *mut *mut u8,
	out_len: *mut usize,
) -> i32;

// VDOM host binding signatures
pub type VdomStrToI32Fn =
	unsafe extern "C" fn(user_data: *mut c_void, ptr: *const u8, len: usize) -> i32;
pub type VdomTwoI32ToI32Fn = unsafe extern "C" fn(user_data: *mut c_void, a: i32, b: i32) -> i32;
pub type VdomSetTextFn =
	unsafe extern "C" fn(user_data: *mut c_void, node_id: i32, ptr: *const u8, len: usize);
pub type VdomGetTextFn =
	unsafe extern "C" fn(user_data: *mut c_void, node_id: i32, out_ptr: *mut u8, max_len: usize) -> i32;
pub type VdomSetAttrFn = unsafe extern "C" fn(
	user_data: *mut c_void,
	node_id: i32,
	k_ptr: *const u8,
	k_len: usize,
	v_ptr: *const u8,
	v_len: usize,
);
pub type VdomGetAttrFn = unsafe extern "C" fn(
	user_data: *mut c_void,
	node_id: i32,
	k_ptr: *const u8,
	k_len: usize,
	out_ptr: *mut u8,
	max_len: usize,
) -> i32;
pub type VdomAddListenerFn = unsafe extern "C" fn(
	user_data: *mut c_void,
	node_id: i32,
	ev_ptr: *const u8,
	ev_len: usize,
	cb_idx: i32,
);

/// C function-pointer table matching the 17 `__rw_*` globals registered in
/// `native/stomp-remote-worker/rw_v8.cpp:759-775` plus the 8 `env::vdom_*` imports.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Js2wasmHostBindings {
	pub user_data: *mut c_void,
	pub free_buf: Option<RwFreeBufFn>,

	// `__rw_*` globals (17)
	pub rw_log: Option<SessionLogCb>,
	pub rw_send_binary: Option<SessionSendCb>,
	pub rw_fetch_async: Option<RwCallFn>,
	pub rw_set_timer: Option<RwCallFn>,
	pub rw_clear_timer: Option<RwCallFn>,
	pub rw_now_ms: Option<RwCallFn>,
	pub rw_read_file: Option<RwCallFn>,
	pub rw_random_bytes: Option<RwCallFn>,
	pub rw_cookie_get: Option<RwCallFn>,
	pub rw_cookie_set: Option<RwCallFn>,
	pub rw_storage_get: Option<RwCallFn>,
	pub rw_storage_set: Option<RwCallFn>,
	pub rw_storage_remove: Option<RwCallFn>,
	pub rw_storage_clear: Option<RwCallFn>,
	pub rw_crypto_digest: Option<RwCallFn>,
	pub rw_crypto_hmac: Option<RwCallFn>,
	pub rw_zlib: Option<RwCallFn>,

	// `env::vdom_*` imports (8)
	pub vdom_get_by_id: Option<VdomStrToI32Fn>,
	pub vdom_create_el: Option<VdomStrToI32Fn>,
	pub vdom_append_child: Option<VdomTwoI32ToI32Fn>,
	pub vdom_set_text: Option<VdomSetTextFn>,
	pub vdom_get_text: Option<VdomGetTextFn>,
	pub vdom_set_attr: Option<VdomSetAttrFn>,
	pub vdom_get_attr: Option<VdomGetAttrFn>,
	pub vdom_add_listener: Option<VdomAddListenerFn>,
}

impl Default for Js2wasmHostBindings {
	fn default() -> Self {
		Self {
			user_data: std::ptr::null_mut(),
			free_buf: None,
			rw_log: None,
			rw_send_binary: None,
			rw_fetch_async: None,
			rw_set_timer: None,
			rw_clear_timer: None,
			rw_now_ms: None,
			rw_read_file: None,
			rw_random_bytes: None,
			rw_cookie_get: None,
			rw_cookie_set: None,
			rw_storage_get: None,
			rw_storage_set: None,
			rw_storage_remove: None,
			rw_storage_clear: None,
			rw_crypto_digest: None,
			rw_crypto_hmac: None,
			rw_zlib: None,
			vdom_get_by_id: None,
			vdom_create_el: None,
			vdom_append_child: None,
			vdom_set_text: None,
			vdom_get_text: None,
			vdom_set_attr: None,
			vdom_get_attr: None,
			vdom_add_listener: None,
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsError {
	pub name: String,
	pub message: String,
	pub loc_idx: i32,
}

pub struct HostState {
	pub logs: Vec<String>,
	pub binary_frames: Vec<Vec<u8>>,
	pub globals: HashMap<String, i64>,
	pub error: Option<JsError>,
	pub mem_backing: Vec<u8>,
	pub table_backing: Vec<*const u8>,
	pub send_cb: Option<SessionSendCb>,
	pub log_cb: Option<SessionLogCb>,
	pub user_data: *mut c_void,
	pub bindings: Js2wasmHostBindings,
	/// Optional N-argument host call handler invoked with a JSON array of arguments.
	/// Stored on `HostState` rather than `Js2wasmHostBindings` to preserve C ABI layout.
	pub call_n_handler: Option<RwCallArgsFn>,
	/// Optional fixed timezone offset override (minutes, UTC - local) for deterministic Date tests.
	pub tz_offset_override_min: Option<i32>,
	/// Host-side staged binary buffers (fetch bodies, binary wire frames) transferred
	/// directly into WASM linear memory on demand without JSON byte-array marshaling.
	pub staged_bodies: HashMap<u64, Vec<u8>>,
	pub staged_bodies_bytes: usize,
	pub next_staged_body_id: u64,
	/// Lazy JIT targets keyed by funcref table slot (`elem_idx`).
	pub lazy_slots: HashMap<u32, (std::sync::Arc<crate::jit::LazyModule>, usize)>,
	/// Call counts per lazy table slot for tiered interp->JIT promotion.
	pub lazy_call_counts: HashMap<u32, u32>,
	/// Number of lazy closures promoted to native JIT in this session.
	pub lazy_jit_compiled: usize,
	/// Number of lazy tier-up attempts skipped (cap or compile error).
	pub lazy_jit_skips: usize,
	/// Unwind trace captured on trap/watchdog abort (`(kind, local_idx, mod_bodies)`).
	pub trap_trace: Vec<(&'static str, u32, u32)>,
	/// Bitmask of logged linear-memory growth milestones / OOM diagnostics.
	pub mem_warn_mask: u8,
	/// Set once linear memory hits `OOM-cap`/`OOM-ovf` so dead sessions stop
	/// pumping further coroutine / timer / fetch / promise turns.
	pub oom_poisoned: bool,
	/// Host-held values the collector must treat as roots (pinned via `pin_gc_root`).
	pub gc_roots: Vec<i64>,
}

impl HostState {
	pub fn new(initial_pages: u32) -> Self {
		let byte_len = (initial_pages as usize).saturating_mul(WASM_PAGE_SIZE);
		Self {
			logs: Vec::new(),
			binary_frames: Vec::new(),
			globals: HashMap::new(),
			error: None,
			mem_backing: vec![0u8; byte_len],
			table_backing: Vec::new(),
			send_cb: None,
			log_cb: None,
			user_data: std::ptr::null_mut(),
			bindings: Js2wasmHostBindings::default(),
			call_n_handler: None,
			tz_offset_override_min: None,
			staged_bodies: HashMap::new(),
			staged_bodies_bytes: 0,
			next_staged_body_id: 1,
			lazy_slots: HashMap::new(),
			lazy_call_counts: HashMap::new(),
			lazy_jit_compiled: 0,
			lazy_jit_skips: 0,
			trap_trace: Vec::new(),
			mem_warn_mask: 0,
			oom_poisoned: false,
			gc_roots: Vec::new(),
		}
	}

	/// Keep `val` alive across collections until `unpin_gc_root` (counted per pin).
	pub fn pin_gc_root(&mut self, val: i64) {
		self.gc_roots.push(val);
	}

	/// Drop one pin of `val`; returns whether it was pinned.
	pub fn unpin_gc_root(&mut self, val: i64) -> bool {
		if let Some(i) = self.gc_roots.iter().rposition(|&v| v == val) {
			self.gc_roots.swap_remove(i);
			true
		} else {
			false
		}
	}

	/// Push a log entry into `self.logs` only when no live log callback is
	/// installed, preventing unbounded retention on long-lived streaming sessions
	/// that never drain `host.logs`.
	pub fn push_log_if_unhooked(&mut self, msg: String) {
		if self.bindings.rw_log.is_none() && self.log_cb.is_none() {
			self.logs.push(msg);
		}
	}

	pub fn stage_bytes(&mut self, bytes: &[u8]) -> u64 {
		// Cap staged buffers per session so unconsumed fetch bodies or frames
		// after JS traps/OOM cannot accumulate unbounded host heap.
		const STAGED_BODIES_MAX_ENTRIES: usize = 256;
		const STAGED_BODIES_MAX_BYTES: usize = 64 * 1024 * 1024;

		let incoming = bytes.len();
		let mut evicted_count: usize = 0;
		let mut evicted_bytes: usize = 0;
		while !self.staged_bodies.is_empty()
			&& (self.staged_bodies.len() >= STAGED_BODIES_MAX_ENTRIES
				|| self.staged_bodies_bytes.saturating_add(incoming) > STAGED_BODIES_MAX_BYTES)
		{
			let Some(&oldest_id) = self.staged_bodies.keys().min() else {
				break;
			};
			if let Some(removed) = self.staged_bodies.remove(&oldest_id) {
				let rlen = removed.len();
				self.staged_bodies_bytes = self.staged_bodies_bytes.saturating_sub(rlen);
				evicted_count += 1;
				evicted_bytes = evicted_bytes.saturating_add(rlen);
			}
		}
		if evicted_count > 0 {
			let mut msg = String::with_capacity(96);
			msg.push_str("[rw-mem] staged_bodies evicted=");
			push_usize_dec(&mut msg, evicted_count);
			msg.push_str(" freed=");
			push_usize_dec(&mut msg, evicted_bytes);
			msg.push_str("B remaining=");
			push_usize_dec(&mut msg, self.staged_bodies.len());
			msg.push_str(" bytes=");
			push_usize_dec(&mut msg, self.staged_bodies_bytes);
			if let Some(cb) = self.bindings.rw_log.or(self.log_cb) {
				let ud = self.binding_user_data();
				unsafe { cb(ud, 3, msg.as_ptr(), msg.len()) };
			} else {
				eprintln!("{msg}");
			}
		}
		let id = self.next_staged_body_id;
		self.next_staged_body_id = self.next_staged_body_id.wrapping_add(1).max(1);
		self.staged_bodies.insert(id, bytes.to_vec());
		self.staged_bodies_bytes = self.staged_bodies_bytes.saturating_add(incoming);
		id
	}

	pub fn take_staged_bytes(&mut self, id: u64) -> Option<Vec<u8>> {
		let removed = self.staged_bodies.remove(&id)?;
		self.staged_bodies_bytes = self.staged_bodies_bytes.saturating_sub(removed.len());
		Some(removed)
	}

	pub fn drop_staged_bytes(&mut self, id: u64) {
		if let Some(removed) = self.staged_bodies.remove(&id) {
			self.staged_bodies_bytes = self.staged_bodies_bytes.saturating_sub(removed.len());
		}
	}

	pub fn binding_user_data(&self) -> *mut c_void {
		if !self.bindings.user_data.is_null() {
			self.bindings.user_data
		} else {
			self.user_data
		}
	}
}

pub const TRAP_STACK_OVERFLOW: i32 = 5;
pub const MAX_JIT_CALL_DEPTH: u32 = 2048;

/// Fixed-layout context struct passed as hidden arg 0 to every JITted WASM function.
#[repr(C)]
pub struct VmContext {
	pub trapped: AtomicI32,
	pub mem_pages: u32,
	pub mem_max_pages: u32,
	pub table_len: u32,
	pub call_depth: u32,
	pub mem_ptr: *mut u8,
	pub mem_len: usize,
	pub table_ptr: *const *const u8,
	pub host: *mut HostState,
}

pub const OFF_TRAPPED: i32 = offset_of!(VmContext, trapped) as i32;
pub const OFF_MEM_PAGES: i32 = offset_of!(VmContext, mem_pages) as i32;
pub const OFF_TABLE_LEN: i32 = offset_of!(VmContext, table_len) as i32;
pub const OFF_CALL_DEPTH: i32 = offset_of!(VmContext, call_depth) as i32;
pub const OFF_MEM_PTR: i32 = offset_of!(VmContext, mem_ptr) as i32;
pub const OFF_MEM_LEN: i32 = offset_of!(VmContext, mem_len) as i32;
pub const OFF_TABLE_PTR: i32 = offset_of!(VmContext, table_ptr) as i32;

unsafe fn read_mem_slice<'a>(vmctx: *const VmContext, ptr: i32, len: i32) -> &'a [u8] {
	if vmctx.is_null() || ptr < 0 || len <= 0 {
		return &[];
	}
	let ctx = unsafe { &*vmctx };
	let start = ptr as usize;
	let end = match start.checked_add(len as usize) {
		Some(e) if e <= ctx.mem_len => e,
		_ => return &[],
	};
	unsafe { std::slice::from_raw_parts(ctx.mem_ptr.add(start), end - start) }
}

unsafe fn read_mem_str(vmctx: *const VmContext, ptr: i32, len: i32) -> String {
	let bytes = unsafe { read_mem_slice(vmctx, ptr, len) };
	std::str::from_utf8(bytes)
		.map(str::to_owned)
		.unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned())
}

unsafe fn read_mem_u32(vmctx: *const VmContext, addr: usize) -> Option<u32> {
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

unsafe fn read_mem_u64(vmctx: *const VmContext, addr: usize) -> Option<u64> {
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

/// Heap block framing shared with `__alloc` in `rust/js2wasm/src/compiler.rs`:
/// `[size|INUSE @ -8][ALLOC_MAGIC @ -4][payload...][size|INUSE @ end-8]`.
pub const ALLOC_MAGIC: u32 = 0x5a4c_3100;
pub const HDR_HEAP_BASE: usize = 1008;
pub const BLK_INUSE: u32 = 1;
pub const BLK_MARK: u32 = 2;
pub const BLK_PINNED: u32 = 4;
pub const BLK_FLAG_MASK: u32 = 7;

/// Allocate one fully framed heap block (header, magic, footer), from the free lists
/// when one fits, else bumped from `HDR_HEAP_PTR`, and return the payload address (8-aligned, zero-filled).
/// `grow_max` lets the memory cap rise to fit (ArrayBuffer payloads).
pub unsafe fn host_bump_block(
	vmctx: *mut VmContext,
	payload_len: usize,
	grow_max: bool,
) -> Option<usize> {
	if vmctx.is_null() {
		return None;
	}
	// Same size buckets as `__alloc`, so a block this makes is a block its bin takes back.
	let payload = match (payload_len.checked_add(7)? & !7).max(16) {
		p if p <= 16 => 16,
		p if p <= 32 => 32,
		p if p <= 64 => 64,
		p => p,
	};
	let total = payload.checked_add(16)?;
	let ctx = unsafe { &mut *vmctx };
	let host = unsafe { &mut *ctx.host };
	if host.mem_backing.len() < 4 {
		return None;
	}
	// Reuse a block the collector (or `__free`) put on a free list before growing the heap.
	if let Some(p) = crate::gc::free_list_alloc(&mut host.mem_backing, payload) {
		return Some(p);
	}
	let mut hp = [0u8; 4];
	hp.copy_from_slice(&host.mem_backing[HDR_HEAP_PTR..HDR_HEAP_PTR + 4]);
	let heap_ptr = (u32::from_le_bytes(hp) as usize).max(STATIC_DATA_START as usize);
	let hdr = (heap_ptr + 7) & !7;
	let needed = hdr.checked_add(total)?;
	if needed > host.mem_backing.len() {
		let new_pages = needed.div_ceil(WASM_PAGE_SIZE) as u32;
		if new_pages > ctx.mem_max_pages {
			if !grow_max {
				return None;
			}
			ctx.mem_max_pages = new_pages;
		}
		host.mem_backing
			.resize((new_pages as usize) * WASM_PAGE_SIZE, 0);
		ctx.mem_pages = new_pages;
		ctx.mem_ptr = host.mem_backing.as_mut_ptr();
		ctx.mem_len = host.mem_backing.len();
	}
	let word = (total as u32) | BLK_INUSE;
	let m = &mut host.mem_backing;
	m[hdr..hdr + 4].copy_from_slice(&word.to_le_bytes());
	m[hdr + 4..hdr + 8].copy_from_slice(&ALLOC_MAGIC.to_le_bytes());
	m[hdr + 8..hdr + 8 + payload].fill(0);
	m[needed - 8..needed - 4].copy_from_slice(&word.to_le_bytes());
	m[HDR_HEAP_PTR..HDR_HEAP_PTR + 4].copy_from_slice(&(needed as u32).to_le_bytes());
	Some(hdr + 8)
}

unsafe fn host_mem<'a>(vmctx: *mut VmContext) -> &'a mut Vec<u8> {
	unsafe { &mut (*(*vmctx).host).mem_backing }
}

fn put_u32(m: &mut [u8], at: usize, v: u32) {
	m[at..at + 4].copy_from_slice(&v.to_le_bytes());
}

/// Allocate a JS string object (`[tag, len, bytes...]`) as a framed heap block.
pub unsafe fn alloc_js_str(vmctx: *mut VmContext, s: &str) -> Option<i64> {
	let bytes = s.as_bytes();
	let at = unsafe { host_bump_block(vmctx, 8usize.checked_add(bytes.len())?, false) }?;
	let m = unsafe { host_mem(vmctx) };
	put_u32(m, at, HEAP_TAG_STR);
	put_u32(m, at + 4, bytes.len() as u32);
	m[at + 8..at + 8 + bytes.len()].copy_from_slice(bytes);
	Some((((TAG_HI_STR as u64) << 32) | (at as u64)) as i64)
}

/// Allocate a `Uint8Array` (`HEAP_TAG_TA`, kind U8) over a fresh `ArrayBuffer`
/// (`HEAP_TAG_ARRAYBUF`) and byte payload: three framed blocks.
pub unsafe fn alloc_js_uint8array(vmctx: *mut VmContext, bytes: &[u8]) -> Option<i64> {
	let byte_len = bytes.len();
	let data_ptr = unsafe { host_bump_block(vmctx, byte_len, false) }?;
	let ab_ptr = unsafe { host_bump_block(vmctx, 16, false) }?;
	let ta_ptr = unsafe { host_bump_block(vmctx, 32, false) }?;
	let m = unsafe { host_mem(vmctx) };
	// [tag, kind=0(U8), ab_ptr, byte_off=0, byte_len, len, props_obj_ptr=0, pad]
	put_u32(m, ta_ptr, HEAP_TAG_TA);
	put_u32(m, ta_ptr + 8, ab_ptr as u32);
	put_u32(m, ta_ptr + 16, byte_len as u32);
	put_u32(m, ta_ptr + 20, byte_len as u32);
	// [tag, byte_len, data_ptr, 0]
	put_u32(m, ab_ptr, HEAP_TAG_ARRAYBUF);
	put_u32(m, ab_ptr + 4, byte_len as u32);
	put_u32(m, ab_ptr + 8, data_ptr as u32);
	m[data_ptr..data_ptr + byte_len].copy_from_slice(bytes);
	Some((((TAG_HI_TA as u64) << 32) | (ta_ptr as u64)) as i64)
}

/// Allocate a JS array object (`HEAP_TAG_ARR = 5`): header block + items block.
/// Layout: `[0..4]=tag, [4..8]=len, [8..12]=cap, [12..16]=items_ptr, [16..24]=props`.
pub unsafe fn alloc_js_arr(vmctx: *mut VmContext, items: &[i64]) -> Option<i64> {
	let len = items.len();
	let cap = len.max(4);
	let items_ptr = unsafe { host_bump_block(vmctx, cap.checked_mul(8)?, false) }?;
	let at = unsafe { host_bump_block(vmctx, 24, false) }?;
	let m = unsafe { host_mem(vmctx) };
	put_u32(m, at, HEAP_TAG_ARR);
	put_u32(m, at + 4, len as u32);
	put_u32(m, at + 8, cap as u32);
	put_u32(m, at + 12, items_ptr as u32);
	for (i, &val) in items.iter().enumerate() {
		let off = items_ptr + i * 8;
		m[off..off + 8].copy_from_slice(&val.to_le_bytes());
	}
	Some((((TAG_HI_ARR as u64) << 32) | (at as u64)) as i64)
}

/// Allocate a JS object (`HEAP_TAG_OBJ = 4`): header block + entries block.
/// Header `[0..4]=tag(4), [4..8]=count, [8..12]=cap, [12..16]=entries_ptr, [16..24]=ht(0)`.
/// Entry (16B): `[0..4]=key_str_ptr, [4..8]=flags(0), [8..16]=val(i64)`.
pub unsafe fn alloc_js_obj(vmctx: *mut VmContext, entries: &[(String, i64)]) -> Option<i64> {
	let mut key_ptrs = Vec::with_capacity(entries.len());
	for (k, _) in entries {
		let k_val = unsafe { alloc_js_str(vmctx, k) }?;
		key_ptrs.push((k_val as u64 & 0xffff_ffff) as u32);
	}
	let count = entries.len();
	let cap = count.max(4);
	let entries_ptr = unsafe { host_bump_block(vmctx, cap.checked_mul(16)?, false) }?;
	let at = unsafe { host_bump_block(vmctx, 24, false) }?;
	let m = unsafe { host_mem(vmctx) };
	put_u32(m, at, HEAP_TAG_OBJ);
	put_u32(m, at + 4, count as u32);
	put_u32(m, at + 8, cap as u32);
	put_u32(m, at + 12, entries_ptr as u32);
	for (i, (&k_ptr, (_, val))) in key_ptrs.iter().zip(entries.iter()).enumerate() {
		let off = entries_ptr + i * 16;
		put_u32(m, off, k_ptr);
		m[off + 8..off + 16].copy_from_slice(&val.to_le_bytes());
	}
	Some((((TAG_HI_OBJ as u64) << 32) | (at as u64)) as i64)
}

/// Split a JSON object string `{...}` into decoded key strings and raw JSON value slices.
pub fn parse_json_object_entries(raw_json: &str) -> Option<Vec<(String, String)>> {
	let s = raw_json.trim();
	if !s.starts_with('{') || !s.ends_with('}') {
		return None;
	}
	let mut rest = s[1..s.len() - 1].trim();
	if rest.is_empty() {
		return Some(Vec::new());
	}
	let mut out = Vec::new();
	while !rest.is_empty() {
		let (key, after_key) = parse_json_str_literal(rest)?;
		let after_ws = after_key.trim_start();
		let after_colon = after_ws.strip_prefix(':')?.trim_start();
		let bytes = after_colon.as_bytes();
		let mut i = 0usize;
		let mut depth = 0usize;
		let mut in_str = false;
		let mut esc = false;
		while i < bytes.len() {
			let b = bytes[i];
			if in_str {
				if esc {
					esc = false;
				} else if b == b'\\' {
					esc = true;
				} else if b == b'"' {
					in_str = false;
				}
			} else {
				match b {
					b'"' => in_str = true,
					b'[' | b'{' => depth += 1,
					b']' | b'}' => {
						if depth == 0 {
							return None;
						}
						depth -= 1;
					}
					b',' if depth == 0 => break,
					_ => {}
				}
			}
			i += 1;
		}
		if in_str || depth != 0 {
			return None;
		}
		let val = after_colon[..i].trim();
		if val.is_empty() {
			return None;
		}
		out.push((key, val.to_owned()));
		rest = after_colon[i..].trim_start();
		if let Some(next) = rest.strip_prefix(',') {
			rest = next.trim_start();
		} else if !rest.is_empty() {
			return None;
		}
	}
	Some(out)
}

/// Escape a UTF-8 string as a JSON string literal.
fn push_json_str(out: &mut String, s: &str) {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	out.push('"');
	let bytes = s.as_bytes();
	let mut start = 0usize;
	for (i, &b) in bytes.iter().enumerate() {
		let esc = match b {
			b'"' => "\\\"",
			b'\\' => "\\\\",
			b'\n' => "\\n",
			b'\r' => "\\r",
			b'\t' => "\\t",
			0x00..=0x1f => "",
			_ => continue,
		};
		if start < i {
			out.push_str(&s[start..i]);
		}
		if !esc.is_empty() {
			out.push_str(esc);
		} else {
			let buf = [b'\\', b'u', b'0', b'0', HEX[(b >> 4) as usize], HEX[(b & 0x0f) as usize]];
			// SAFETY: buf is pure ASCII bytes.
			out.push_str(unsafe { std::str::from_utf8_unchecked(&buf) });
		}
		start = i + 1;
	}
	if start < bytes.len() {
		out.push_str(&s[start..]);
	}
	out.push('"');
}

/// Encode a NaN-boxed `js2wasm` i64 value to JSON.
pub unsafe fn encode_val_json(vmctx: *const VmContext, raw: i64) -> String {
	let bits = raw as u64;
	let hi = (bits >> 32) as u32;
	let lo = (bits & 0xffff_ffff) as u32;
	match hi {
		TAG_HI_UNDEF | TAG_HI_NULL => "null".to_owned(),
		TAG_HI_BOOL => {
			if lo != 0 {
				"true".to_owned()
			} else {
				"false".to_owned()
			}
		}
		TAG_HI_STR => {
			let addr = lo as usize;
			let s = if let Some(len) = unsafe { read_mem_u32(vmctx, addr + 4) } {
				unsafe { read_mem_str(vmctx, (addr + 8) as i32, len as i32) }
			} else {
				String::new()
			};
			let mut out = String::with_capacity(s.len() + 2);
			push_json_str(&mut out, &s);
			out
		}
		TAG_HI_ARR => {
			let addr = lo as usize;
			let len = unsafe { read_mem_u32(vmctx, addr + 4) }.unwrap_or(0) as usize;
			let items = unsafe { read_mem_u32(vmctx, addr + 12) }.unwrap_or(0) as usize;
			let capped = len.min(16 * 1024 * 1024);
			let mut out = String::with_capacity(capped.min(4096) * 4 + 2);
			out.push('[');
			let mut first = true;
			for i in 0..capped {
				if let Some(el) = unsafe { read_mem_u64(vmctx, items + i * 8) } {
					if !first {
						out.push(',');
					}
					first = false;
					out.push_str(&unsafe { encode_val_json(vmctx, el as i64) });
				}
			}
			out.push(']');
			out
		}
		TAG_HI_OBJ => "{}".to_owned(),
		TAG_HI_CLOSURE => "\"[Function]\"".to_owned(),
		TAG_HI_DOM => "\"[DOMNode]\"".to_owned(),
		TAG_HI_BIGINT => "\"[BigInt]\"".to_owned(),
		TAG_HI_ARRAYBUF => {
			let bytes = unsafe { read_arraybuf_slice(vmctx, lo as usize) }.unwrap_or(&[]);
			encode_bytes_json(bytes)
		}
		TAG_HI_TA => {
			let bytes = unsafe { read_typed_array_slice(vmctx, lo as usize) }.unwrap_or(&[]);
			encode_bytes_json(bytes)
		}
		_ => {
			let n = f64::from_bits(bits);
			if n.is_nan() || n.is_infinite() {
				"null".to_owned()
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
	}
}

fn parse_json_str_literal(s: &str) -> Option<(String, &str)> {
	let bytes = s.as_bytes();
	if bytes.first() != Some(&b'"') {
		return None;
	}
	let body = &bytes[1..];
	let mut i = 0usize;
	while i < body.len() {
		let b = body[i];
		if b == b'"' {
			return Some((s[1..1 + i].to_owned(), &s[2 + i..]));
		}
		if b == b'\\' {
			break;
		}
		i += 1;
	}
	if i >= body.len() {
		return None;
	}
	let mut out = String::with_capacity(i + 16);
	out.push_str(&s[1..1 + i]);
	let mut chars = s[1 + i..].char_indices();
	let mut esc = false;
	for (off, ch) in &mut chars {
		if esc {
			match ch {
				'"' => out.push('"'),
				'\\' => out.push('\\'),
				'/' => out.push('/'),
				'n' => out.push('\n'),
				'r' => out.push('\r'),
				't' => out.push('\t'),
				'b' => out.push('\x08'),
				'f' => out.push('\x0c'),
				'u' => {
					let rest = &s[1 + i + off + 1..];
					if rest.len() >= 4
						&& let Ok(code) = u32::from_str_radix(&rest[..4], 16)
						&& let Some(c) = char::from_u32(code)
					{
						out.push(c);
						return Some((out, &rest[4..]));
					}
					return None;
				}
				other => out.push(other),
			}
			esc = false;
		} else if ch == '\\' {
			esc = true;
		} else if ch == '"' {
			return Some((out, &s[1 + i + off + 1..]));
		} else {
			out.push(ch);
		}
	}
	None
}

/// Parse a UTF-8 JSON array string into its top-level element JSON slices.
///
/// Handles arbitrarily nested arrays/objects, strings with backslash escapes
/// (including `\uXXXX`), numbers, booleans, and `null`. Returns `None` if
/// `raw_json` is not a well-formed JSON array.
pub fn parse_json_array_elements(raw_json: &str) -> Option<Vec<String>> {
	let s = raw_json.trim();
	if !s.starts_with('[') || !s.ends_with(']') {
		return None;
	}
	let bytes = s.as_bytes();
	let mut i = 1usize;
	let end = bytes.len() - 1;
	while i < end && bytes[i].is_ascii_whitespace() {
		i += 1;
	}
	if i == end {
		return Some(Vec::new());
	}

	let mut elements = Vec::new();
	while i < end {
		while i < end && bytes[i].is_ascii_whitespace() {
			i += 1;
		}
		if i >= end {
			break;
		}
		let start = i;
		let mut depth = 0usize;
		let mut in_str = false;
		let mut esc = false;
		while i < end {
			let b = bytes[i];
			if in_str {
				if esc {
					esc = false;
				} else if b == b'\\' {
					esc = true;
				} else if b == b'"' {
					in_str = false;
				}
			} else {
				match b {
					b'"' => in_str = true,
					b'[' | b'{' => depth += 1,
					b']' | b'}' => {
						if depth == 0 {
							return None;
						}
						depth -= 1;
					}
					b',' if depth == 0 => break,
					_ => {}
				}
			}
			i += 1;
		}
		if in_str || depth != 0 {
			return None;
		}
		let elem = s[start..i].trim();
		if elem.is_empty() {
			return None;
		}
		elements.push(elem.to_owned());
		if i < end && bytes[i] == b',' {
			i += 1;
		}
	}
	Some(elements)
}

/// Format a list of already-JSON-encoded argument strings as a JSON array.
pub fn pack_json_args_array(args: &[String]) -> String {
	let cap = args.iter().map(|s| s.len() + 1).sum::<usize>() + 2;
	let mut out = String::with_capacity(cap);
	out.push('[');
	for (i, a) in args.iter().enumerate() {
		if i > 0 {
			out.push(',');
		}
		out.push_str(a);
	}
	out.push(']');
	out
}

/// Decode a JSON literal (string, number, bool, null, or first element of a JSON array)
/// into a NaN-boxed `js2wasm` i64 value.
pub unsafe fn decode_json_to_val(vmctx: *mut VmContext, raw_json: &str) -> i64 {
	let s = raw_json.trim();
	if s.is_empty() || s == "undefined" {
		return VAL_UNDEF;
	}
	if s == "null" {
		return VAL_NULL;
	}
	if s == "true" {
		return VAL_TRUE;
	}
	if s == "false" {
		return VAL_FALSE;
	}
	if s.starts_with('"') {
		if let Some((decoded, _)) = parse_json_str_literal(s) {
			return unsafe { alloc_js_str(vmctx, &decoded) }.unwrap_or(VAL_UNDEF);
		}
		return VAL_UNDEF;
	}
	if s.starts_with('[') {
		if let Some(elems) = parse_json_array_elements(s) {
			let mut vals = Vec::with_capacity(elems.len());
			for el in elems {
				vals.push(unsafe { decode_json_to_val(vmctx, &el) });
			}
			return unsafe { alloc_js_arr(vmctx, &vals) }.unwrap_or(VAL_UNDEF);
		}
		return VAL_UNDEF;
	}
	if s.starts_with('{') {
		if let Some(pairs) = parse_json_object_entries(s) {
			let mut decoded = Vec::with_capacity(pairs.len());
			for (k, raw_v) in pairs {
				let v = unsafe { decode_json_to_val(vmctx, &raw_v) };
				decoded.push((k, v));
			}
			return unsafe { alloc_js_obj(vmctx, &decoded) }.unwrap_or(VAL_UNDEF);
		}
		return VAL_UNDEF;
	}
	if let Ok(n) = s.parse::<f64>() {
		return f64::to_bits(n) as i64;
	}
	VAL_UNDEF
}

/// Format an IEEE 754 `f64` using ECMAScript `Number::toString(10)` shortest
/// round-trip rules (no external crates).
pub fn format_ecma_f64(n: f64) -> String {
	if n.is_nan() {
		return "NaN".to_owned();
	}
	if n.is_infinite() {
		return if n.is_sign_negative() {
			"-Infinity".to_owned()
		} else {
			"Infinity".to_owned()
		};
	}
	if n == 0.0 {
		return "0".to_owned();
	}
	let neg = n.is_sign_negative();
	let abs = n.abs();
	struct StackBuf {
		buf: [u8; 32],
		len: usize,
	}
	impl std::fmt::Write for StackBuf {
		fn write_str(&mut self, s: &str) -> std::fmt::Result {
			let b = s.as_bytes();
			let end = self.len + b.len();
			if end > self.buf.len() {
				return Err(std::fmt::Error);
			}
			self.buf[self.len..end].copy_from_slice(b);
			self.len = end;
			Ok(())
		}
	}
	let mut sb = StackBuf {
		buf: [0u8; 32],
		len: 0,
	};
	let _ = write!(sb, "{abs:e}");
	let chosen = std::str::from_utf8(&sb.buf[..sb.len]).unwrap_or("0");

	let (mant, exp_str) = chosen.split_once('e').unwrap_or((chosen, "0"));
	let exp: i32 = exp_str.parse().unwrap_or(0);
	let mut dbuf = [0u8; 24];
	let mut dlen = 0usize;
	for &b in mant.as_bytes() {
		if b != b'.' && dlen < dbuf.len() {
			dbuf[dlen] = b;
			dlen += 1;
		}
	}
	while dlen > 1 && dbuf[dlen - 1] == b'0' {
		dlen -= 1;
	}
	let digits = std::str::from_utf8(&dbuf[..dlen]).unwrap_or("0");
	let k = dlen as i32;
	let n_exp = exp + 1;

	let mut out = String::with_capacity(28);
	if neg {
		out.push('-');
	}
	if k <= n_exp && n_exp <= 21 {
		out.push_str(digits);
		for _ in 0..(n_exp - k) {
			out.push('0');
		}
	} else if 0 < n_exp && n_exp <= 21 {
		let split = n_exp as usize;
		out.push_str(&digits[..split]);
		out.push('.');
		out.push_str(&digits[split..]);
	} else if -6 < n_exp && n_exp <= 0 {
		out.push_str("0.");
		for _ in 0..(-n_exp) {
			out.push('0');
		}
		out.push_str(digits);
	} else {
		let e = n_exp - 1;
		if k == 1 {
			out.push_str(digits);
		} else {
			out.push_str(&digits[..1]);
			out.push('.');
			out.push_str(&digits[1..]);
		}
		out.push('e');
		if e >= 0 {
			out.push('+');
		} else {
			out.push('-');
		}
		push_usize_dec(&mut out, e.unsigned_abs() as usize);
	}
	out
}

/// Decode a NaN-boxed `js2wasm` i64 value to a human-readable string for logging.
pub unsafe fn format_js_val(vmctx: *const VmContext, raw: i64) -> String {
	let bits = raw as u64;
	let hi = (bits >> 32) as u32;
	let lo = (bits & 0xffff_ffff) as u32;
	match hi {
		TAG_HI_UNDEF => "undefined".to_owned(),
		TAG_HI_NULL => "null".to_owned(),
		TAG_HI_BOOL => {
			if lo != 0 {
				"true".to_owned()
			} else {
				"false".to_owned()
			}
		}
		TAG_HI_STR => {
			let addr = lo as usize;
			if let Some(len) = unsafe { read_mem_u32(vmctx, addr + 4) } {
				unsafe { read_mem_str(vmctx, (addr + 8) as i32, len as i32) }
			} else {
				String::new()
			}
		}
		TAG_HI_OBJ => "[object Object]".to_owned(),
		TAG_HI_ARR => {
			let addr = lo as usize;
			let len = unsafe { read_mem_u32(vmctx, addr + 4) }.unwrap_or(0) as usize;
			let items = unsafe { read_mem_u32(vmctx, addr + 12) }.unwrap_or(0) as usize;
			let cap = len.min(64);
			let mut out = String::with_capacity(cap * 4 + 2);
			out.push('[');
			let mut first = true;
			for i in 0..cap {
				if let Some(el) = unsafe { read_mem_u64(vmctx, items + i * 8) } {
					if !first {
						out.push(',');
					}
					first = false;
					out.push_str(&unsafe { format_js_val(vmctx, el as i64) });
				}
			}
			out.push(']');
			out
		}
		TAG_HI_CLOSURE => "[Function]".to_owned(),
		TAG_HI_DOM => "[DOMNode]".to_owned(),
		TAG_HI_BIGINT => "[BigInt]".to_owned(),
		TAG_HI_ARRAYBUF => {
			let bytes = unsafe { read_arraybuf_slice(vmctx, lo as usize) }.unwrap_or(&[]);
			let mut out = String::with_capacity(24);
			out.push_str("[ArrayBuffer(");
			push_usize_dec(&mut out, bytes.len());
			out.push_str(")]");
			out
		}
		TAG_HI_TA => {
			let bytes = unsafe { read_typed_array_slice(vmctx, lo as usize) }.unwrap_or(&[]);
			let mut out = String::with_capacity(24);
			out.push_str("[TypedArray(");
			push_usize_dec(&mut out, bytes.len());
			out.push_str(")]");
			out
		}
		_ => format_ecma_f64(f64::from_bits(bits)),
	}
}

#[inline]
fn push_usize_dec(out: &mut String, mut n: usize) {
	if n == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut pos = 20usize;
	while n > 0 {
		pos -= 1;
		buf[pos] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	// SAFETY: buf[pos..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..20]) });
}

#[inline]
fn push_u8_dec(out: &mut String, v: u8) {
	if v >= 100 {
		out.push((b'0' + v / 100) as char);
		out.push((b'0' + (v / 10) % 10) as char);
		out.push((b'0' + v % 10) as char);
	} else if v >= 10 {
		out.push((b'0' + v / 10) as char);
		out.push((b'0' + v % 10) as char);
	} else {
		out.push((b'0' + v) as char);
	}
}

fn encode_bytes_json(bytes: &[u8]) -> String {
	let mut out = String::with_capacity(bytes.len() * 4 + 2);
	out.push('[');
	for (i, &b) in bytes.iter().enumerate() {
		if i > 0 {
			out.push(',');
		}
		push_u8_dec(&mut out, b);
	}
	out.push(']');
	out
}

/// Borrow the backing bytes of a `HEAP_TAG_ARRAYBUF` heap object with bounds checks.
unsafe fn read_arraybuf_slice<'a>(vmctx: *const VmContext, addr: usize) -> Option<&'a [u8]> {
	if vmctx.is_null() {
		return None;
	}
	let tag = unsafe { read_mem_u32(vmctx, addr) }?;
	if tag != HEAP_TAG_ARRAYBUF {
		return None;
	}
	let byte_len = unsafe { read_mem_u32(vmctx, addr + 4) }? as usize;
	let ext_id = unsafe { read_mem_u32(vmctx, addr + 12) }.unwrap_or(0);
	if ext_id != 0 {
		let (ptr, view_len) = ext_mem_view_for_id(ext_id as i32)?;
		if ptr.is_null() || byte_len > view_len {
			return None;
		}
		return Some(unsafe { std::slice::from_raw_parts(ptr, byte_len) });
	}
	let data_ptr = unsafe { read_mem_u32(vmctx, addr + 8) }? as usize;
	if data_ptr == 0 {
		return if byte_len == 0 { Some(&[]) } else { None };
	}
	let ctx = unsafe { &*vmctx };
	let end = data_ptr.checked_add(byte_len)?;
	if end > ctx.mem_len {
		return None;
	}
	Some(unsafe { std::slice::from_raw_parts(ctx.mem_ptr.add(data_ptr), byte_len) })
}

/// Borrow the viewed byte slice of a `HEAP_TAG_TA` (TypedArray / DataView) heap object.
unsafe fn read_typed_array_slice<'a>(vmctx: *const VmContext, addr: usize) -> Option<&'a [u8]> {
	if vmctx.is_null() {
		return None;
	}
	let tag = unsafe { read_mem_u32(vmctx, addr) }?;
	if tag != HEAP_TAG_TA {
		return None;
	}
	let ab_ptr = unsafe { read_mem_u32(vmctx, addr + 8) }? as usize;
	let byte_off = unsafe { read_mem_u32(vmctx, addr + 12) }? as usize;
	let byte_len = unsafe { read_mem_u32(vmctx, addr + 16) }? as usize;
	let ab_bytes = unsafe { read_arraybuf_slice(vmctx, ab_ptr) }?;
	let end = byte_off.checked_add(byte_len)?;
	if end > ab_bytes.len() {
		return None;
	}
	Some(&ab_bytes[byte_off..end])
}

/// Extract raw bytes from a NaN-boxed JS array of numbers, TypedArray, ArrayBuffer, JS string, or single byte.
pub(crate) unsafe fn decode_binary_arg(vmctx: *const VmContext, raw: i64) -> Vec<u8> {
	let bits = raw as u64;
	let hi = (bits >> 32) as u32;
	let lo = (bits & 0xffff_ffff) as u32;
	match hi {
		TAG_HI_ARR => {
			let addr = lo as usize;
			let len = unsafe { read_mem_u32(vmctx, addr + 4) }.unwrap_or(0) as usize;
			let items = unsafe { read_mem_u32(vmctx, addr + 12) }.unwrap_or(0) as usize;
			let mut out = Vec::with_capacity(len);
			for i in 0..len {
				if let Some(el) = unsafe { read_mem_u64(vmctx, items + i * 8) } {
					let el_hi = (el >> 32) as u32;
					if el_hi < TAG_HI_UNDEF || el_hi > TAG_HI_TA {
						let f = f64::from_bits(el);
						out.push((f as i64 & 0xff) as u8);
					} else {
						out.push(0);
					}
				}
			}
			out
		}
		TAG_HI_ARRAYBUF => unsafe { read_arraybuf_slice(vmctx, lo as usize) }
			.map(<[u8]>::to_vec)
			.unwrap_or_default(),
		TAG_HI_TA => unsafe { read_typed_array_slice(vmctx, lo as usize) }
			.map(<[u8]>::to_vec)
			.unwrap_or_default(),
		TAG_HI_STR => {
			let addr = lo as usize;
			if let Some(len) = unsafe { read_mem_u32(vmctx, addr + 4) } {
				unsafe { read_mem_slice(vmctx, (addr + 8) as i32, len as i32) }.to_vec()
			} else {
				Vec::new()
			}
		}
		TAG_HI_UNDEF | TAG_HI_NULL => Vec::new(),
		_ => {
			let f = f64::from_bits(bits);
			vec![(f as i64 & 0xff) as u8]
		}
	}
}

// ---------------------------------------------------------------------------
// Runtime helper callbacks registered with Cranelift JIT
// ---------------------------------------------------------------------------

pub(crate) unsafe fn format_js_stack_compact(vmctx: *mut VmContext, max_frames: usize) -> String {
	let sess = crate::wasm_engine::active_session_ptr();
	let depth = unsafe { read_mem_u32(vmctx, 16) }.unwrap_or(0) as usize;
	if depth == 0 {
		return "<empty>".to_owned();
	}
	let count = depth.min(max_frames);
	let mut out = String::with_capacity(count * 16);
	for i in 0..count {
		if i > 0 {
			out.push_str(" <- ");
		}
		let logical = depth - 1 - i;
		let slot = logical % 48;
		let tidx = unsafe { read_mem_u32(vmctx, 128 + slot * 8) }.unwrap_or(0);
		if !sess.is_null() {
			if let Some(desc) = unsafe { (*sess).describe_table_idx(tidx) } {
				out.push_str(&desc);
				continue;
			}
		}
		out.push_str("fn#");
		push_usize_dec(&mut out, tidx as usize);
	}
	out
}

unsafe fn log_mem_event(
	vmctx: *mut VmContext,
	bit: u8,
	tag: &str,
	old_pages: u32,
	delta: i32,
	new_pages: u32,
	max_pages: u32,
) {
	let host = unsafe { &mut *(*vmctx).host };
	if bit == 0x08 {
		host.oom_poisoned = true;
	}
	if (host.mem_warn_mask & bit) != 0 {
		return;
	}
	host.mem_warn_mask |= bit;
	let heap_ptr = unsafe { read_mem_u32(vmctx, HDR_HEAP_PTR) }.unwrap_or(0);
	let stack = unsafe { format_js_stack_compact(vmctx, 10) };
	let mut msg = String::with_capacity(tag.len() + stack.len() + 144);
	msg.push_str("[rw-mem] ");
	msg.push_str(tag);
	msg.push_str(" old_pages=");
	push_usize_dec(&mut msg, old_pages as usize);
	msg.push_str(" (");
	push_usize_dec(&mut msg, (old_pages / 16) as usize);
	msg.push_str("MB) delta=");
	if delta < 0 {
		msg.push('-');
		push_usize_dec(&mut msg, delta.unsigned_abs() as usize);
	} else {
		push_usize_dec(&mut msg, delta as usize);
	}
	msg.push_str(" new_pages=");
	push_usize_dec(&mut msg, new_pages as usize);
	msg.push_str(" (");
	push_usize_dec(&mut msg, (new_pages / 16) as usize);
	msg.push_str("MB) max_pages=");
	push_usize_dec(&mut msg, max_pages as usize);
	msg.push_str(" (");
	push_usize_dec(&mut msg, (max_pages / 16) as usize);
	msg.push_str("MB) heap_ptr=0x");
	push_usize_hex(&mut msg, heap_ptr as usize);
	msg.push_str(" stack=");
	msg.push_str(&stack);
	if let Some(cb) = host.bindings.rw_log.or(host.log_cb) {
		let ud = host.binding_user_data();
		unsafe { cb(ud, 3, msg.as_ptr(), msg.len()) };
	}
}

thread_local! {
	static ENTRY_STACK_TOP: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) struct EntryStackGuard(usize);

impl EntryStackGuard {
	#[inline(never)]
	pub(crate) fn enter() -> Self {
		let anchor: usize = 0;
		let top = &anchor as *const usize as usize;
		let prev = ENTRY_STACK_TOP.with(|c| {
			let p = c.get();
			if p == 0 {
				c.set(top);
			}
			p
		});
		Self(prev)
	}
}

impl Drop for EntryStackGuard {
	fn drop(&mut self) {
		ENTRY_STACK_TOP.with(|c| c.set(self.0));
	}
}

fn active_stack_top() -> Option<usize> {
	if let Some(top) = crate::coro::active_coro_stack_top() {
		return Some(top);
	}
	let top = ENTRY_STACK_TOP.with(|c| c.get());
	if top != 0 { Some(top) } else { None }
}

/// Save callee-saved registers onto the active stack and run a
/// conservative mid-turn GC over `[sp..stack_top)`.
#[inline(never)]
unsafe fn gc_with_saved_regs(mem: &mut [u8], extra_roots: &[i64], stack_top: usize) -> usize {
	let mut saved_regs: [u64; 6] = [0; 6];
	#[cfg(all(target_arch = "x86_64", unix))]
	unsafe {
		core::arch::asm!(
			"mov [{p}], rbx",
			"mov [{p} + 8], rbp",
			"mov [{p} + 16], r12",
			"mov [{p} + 24], r13",
			"mov [{p} + 32], r14",
			"mov [{p} + 40], r15",
			p = in(reg) saved_regs.as_mut_ptr(),
			options(nostack, preserves_flags),
		);
	}
	let saved_regs = std::hint::black_box(saved_regs);
	let sp = &saved_regs as *const [u64; 6] as usize;
	if sp >= stack_top || stack_top - sp > 2 * 1024 * 1024 {
		return 0;
	}
	let stack_len = stack_top - sp;
	let stack_bytes = unsafe { std::slice::from_raw_parts(sp as *const u8, stack_len) };
	match crate::gc::gc_collect_with_stack(mem, extra_roots, stack_bytes) {
		Ok(st) => {
			if std::env::var("JS2WASM_GC_LOG").map(|v| v == "1").unwrap_or(false) {
				eprintln!(
					"[gc-mid] freed={}B live={}B heap={}B stack={}B",
					st.freed_bytes, st.live_bytes, st.heap_end_after, stack_len
				);
			}
			st.freed_bytes
		}
		Err(e) => {
			if std::env::var("JS2WASM_GC_LOG").map(|v| v == "1").unwrap_or(false) {
				eprintln!("[gc-mid-err] {e}");
			}
			0
		}
	}
}

pub unsafe extern "C" fn rt_memory_grow(vmctx: *mut VmContext, delta: i32) -> i32 {
	if vmctx.is_null() || delta < 0 {
		if !vmctx.is_null() {
			let ctx = unsafe { &*vmctx };
			unsafe { log_mem_event(vmctx, 0x08, "OOM-neg", ctx.mem_pages, delta, 0, ctx.mem_max_pages) };
		}
		return -1;
	}
	let ctx = unsafe { &mut *vmctx };
	let old_pages = ctx.mem_pages;
	let Some(new_pages) = old_pages.checked_add(delta as u32) else {
		unsafe { log_mem_event(vmctx, 0x08, "OOM-ovf", old_pages, delta, u32::MAX, ctx.mem_max_pages) };
		return -1;
	};
	if new_pages > ctx.mem_max_pages {
		unsafe { log_mem_event(vmctx, 0x08, "OOM-cap", old_pages, delta, new_pages, ctx.mem_max_pages) };
		return -1;
	}
	let host = unsafe { &mut *ctx.host };
	let new_len = (new_pages as usize).saturating_mul(WASM_PAGE_SIZE);
	host.mem_backing.resize(new_len, 0);
	ctx.mem_pages = new_pages;
	ctx.mem_ptr = host.mem_backing.as_mut_ptr();
	ctx.mem_len = host.mem_backing.len();
	if new_pages >= 16384 {
		unsafe { log_mem_event(vmctx, 0x04, "1024MB", old_pages, delta, new_pages, ctx.mem_max_pages) };
	} else if new_pages >= 8192 {
		unsafe { log_mem_event(vmctx, 0x02, "512MB", old_pages, delta, new_pages, ctx.mem_max_pages) };
	} else if new_pages >= 4096 {
		unsafe { log_mem_event(vmctx, 0x01, "256MB", old_pages, delta, new_pages, ctx.mem_max_pages) };
	}
	old_pages as i32
}

/// Promote a hot lazy table slot to native JIT once it crosses its call
/// threshold, bounded by per-session and transitive-callee caps.
pub unsafe fn try_tier_up_lazy_slot(
	vmctx: *mut VmContext,
	elem_idx: u32,
	lazy_mod: &std::sync::Arc<crate::jit::LazyModule>,
	local_idx: usize,
) -> Option<*const u8> {
	const MAX_TIERED_JIT_FUNCS_PER_SESSION: usize = 4096;
	const MAX_TIERED_JIT_CALLEES: usize = 2048;
	let ctx = unsafe { &mut *vmctx };
	let host = unsafe { &mut *ctx.host };
	let has_eager_helpers = lazy_mod.eager_ptrs.first().is_some_and(|p| !p.is_null());
	let tier_threshold: u32 = if has_eager_helpers { 16 } else { 8 };
	let count = host.lazy_call_counts.entry(elem_idx).or_insert(0);
	*count = count.saturating_add(1);
	if *count != tier_threshold {
		return None;
	}
	if host.lazy_jit_compiled >= MAX_TIERED_JIT_FUNCS_PER_SESSION {
		host.lazy_jit_skips += 1;
		return None;
	}
	let ptr = match crate::jit::compile_single_lazy_func_bounded(
		lazy_mod,
		local_idx,
		MAX_TIERED_JIT_CALLEES,
	) {
		Ok(p) => p,
		Err(_) => {
			host.lazy_jit_skips += 1;
			return None;
		}
	};
	let slot = elem_idx as usize;
	if slot < host.table_backing.len() {
		host.table_backing[slot] = ptr;
	}
	host.lazy_slots.remove(&elem_idx);
	host.lazy_call_counts.remove(&elem_idx);
	host.lazy_jit_compiled += 1;
	Some(ptr)
}

pub unsafe extern "C" fn rt_interp_closure(
	vmctx: *mut VmContext,
	elem_idx: u32,
	p0: i32,
	p1: i32,
	p2: i64,
	p3: i64,
	p4: i64,
	p5: i64,
	p6: i64,
	p7: i64,
) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let ctx = unsafe { &mut *vmctx };
	let Some((lazy_mod, local_idx)) = ({
		let host = unsafe { &*ctx.host };
		host.lazy_slots.get(&elem_idx).cloned()
	}) else {
		unsafe { rt_trap(vmctx, 3) };
		return VAL_UNDEF;
	};
	if let Some(ptr) = unsafe { try_tier_up_lazy_slot(vmctx, elem_idx, &lazy_mod, local_idx) } {
		let f: unsafe extern "C" fn(
			*mut VmContext,
			i32,
			i32,
			i64,
			i64,
			i64,
			i64,
			i64,
			i64,
		) -> i64 = unsafe { std::mem::transmute(ptr) };
		return unsafe { f(vmctx, p0, p1, p2, p3, p4, p5, p6, p7) };
	}
	let args = [
		crate::interp::Val::I32(p0),
		crate::interp::Val::I32(p1),
		crate::interp::Val::I64(p2),
		crate::interp::Val::I64(p3),
		crate::interp::Val::I64(p4),
		crate::interp::Val::I64(p5),
		crate::interp::Val::I64(p6),
		crate::interp::Val::I64(p7),
	];
	unsafe { crate::interp::exec_closure(vmctx, &lazy_mod, local_idx, args) }
}

pub unsafe extern "C" fn rt_lazy_compile(vmctx: *mut VmContext, elem_idx: u32) -> *const u8 {
	if vmctx.is_null() {
		return std::ptr::null();
	}
	let ctx = unsafe { &mut *vmctx };
	let host = unsafe { &mut *ctx.host };
	let entry = host.lazy_slots.get(&elem_idx).cloned();
	let Some((lazy_mod, local_idx)) = entry else {
		ctx.trapped.store(3, Ordering::Release);
		if host.error.is_none() {
			let mut message = String::with_capacity(46);
			message.push_str("invalid indirect call target (slot ");
			crate::push_u64_dec(&mut message, u64::from(elem_idx));
			message.push(')');
			host.error = Some(JsError {
				name: "RuntimeError".to_owned(),
				message,
				loc_idx: -1,
			});
		}
		return std::ptr::null();
	};
	match crate::jit::compile_single_lazy_func(&lazy_mod, local_idx) {
		Ok(ptr) => {
			let slot = elem_idx as usize;
			if slot < host.table_backing.len() {
				host.table_backing[slot] = ptr;
			}
			host.lazy_slots.remove(&elem_idx);
			ptr
		}
		Err(msg) => {
			ctx.trapped.store(1, Ordering::Release);
			host.error = Some(JsError {
				name: "RuntimeError".to_owned(),
				message: msg,
				loc_idx: -1,
			});
			std::ptr::null()
		}
	}
}

pub unsafe extern "C" fn rt_trap(vmctx: *mut VmContext, code: i32) {
	if vmctx.is_null() {
		return;
	}
	let ctx = unsafe { &mut *vmctx };
	if ctx.trapped.load(Ordering::Acquire) == TRAP_TERMINATED {
		let host = unsafe { &mut *ctx.host };
		if host.error.is_none() {
			host.error = Some(JsError {
				name: "TerminationError".to_owned(),
				message: "execution terminated".to_owned(),
				loc_idx: -1,
			});
		}
		return;
	}
	let trap_code = if code == 0 { 1 } else { code };
	ctx.trapped.store(trap_code, Ordering::Release);
	let host = unsafe { &mut *ctx.host };
	if host.error.is_none() {
		let (name, msg) = match trap_code {
			1 => ("RuntimeError".to_owned(), "unreachable executed".to_owned()),
			2 => {
				let mut msg = String::with_capacity(80);
				msg.push_str("out of bounds memory access (jit mem_len=0x");
				push_usize_hex(&mut msg, ctx.mem_len);
				msg.push_str(" pages=");
				push_usize_dec(&mut msg, ctx.mem_pages as usize);
				msg.push('/');
				push_usize_dec(&mut msg, ctx.mem_max_pages as usize);
				msg.push(')');
				("RuntimeError".to_owned(), msg)
			}
			3 => ("RuntimeError".to_owned(), "invalid indirect call target".to_owned()),
			4 => ("RuntimeError".to_owned(), "integer divide by zero".to_owned()),
			TRAP_STACK_OVERFLOW => (
				"RangeError".to_owned(),
				"Maximum call stack size exceeded".to_owned(),
			),
			TRAP_TERMINATED => ("TerminationError".to_owned(), "execution terminated".to_owned()),
			_ => ("RuntimeError".to_owned(), "wasm trap".to_owned()),
		};
		host.error = Some(JsError {
			name,
			message: msg,
			loc_idx: -1,
		});
	}
}

fn push_usize_hex(out: &mut String, mut n: usize) {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut buf = [0u8; 16];
	let mut pos = buf.len();
	if n == 0 {
		pos -= 1;
		buf[pos] = b'0';
	} else {
		while n > 0 {
			pos -= 1;
			buf[pos] = HEX[n & 0xf];
			n >>= 4;
		}
	}
	if let Ok(s) = std::str::from_utf8(&buf[pos..]) {
		out.push_str(s);
	}
}

/// Record an unwinding frame during trap/watchdog termination (zero normal-path cost).
pub unsafe extern "C" fn rt_note_trap_frame(
	vmctx: *mut VmContext,
	is_interp: i32,
	local_idx: u32,
	mod_bodies: u32,
) {
	if vmctx.is_null() {
		return;
	}
	let host = unsafe { &mut *(*vmctx).host };
	if host.trap_trace.len() < 24 {
		let kind = if is_interp != 0 { "interp" } else { "jit" };
		host.trap_trace.push((kind, local_idx, mod_bodies));
	}
}

pub unsafe extern "C" fn rt_trap_oob(vmctx: *mut VmContext, addr: usize, size: u32, func_idx: u32) {
	if vmctx.is_null() {
		return;
	}
	let ctx = unsafe { &mut *vmctx };
	ctx.trapped.store(2, Ordering::Release);
	let host = unsafe { &mut *ctx.host };
	if host.error.is_none() {
		host.error = Some(JsError {
			name: "RuntimeError".to_owned(),
			message: {
				let mut msg = String::with_capacity(112);
				msg.push_str("out of bounds memory access (jit func=");
				push_usize_dec(&mut msg, func_idx as usize);
				msg.push_str(" addr=0x");
				push_usize_hex(&mut msg, addr);
				msg.push_str(" size=");
				push_usize_dec(&mut msg, size as usize);
				msg.push_str(" mem_len=0x");
				push_usize_hex(&mut msg, ctx.mem_len);
				msg.push_str(" pages=");
				push_usize_dec(&mut msg, ctx.mem_pages as usize);
				msg.push('/');
				push_usize_dec(&mut msg, ctx.mem_max_pages as usize);
				msg.push(')');
				msg
			},
			loc_idx: -1,
		});
	}
}

// ---------------------------------------------------------------------------
// `env.*` WASM host imports
// ---------------------------------------------------------------------------

pub unsafe extern "C" fn host_log(vmctx: *mut VmContext, ptr: i32, len: i32) {
	if vmctx.is_null() {
		return;
	}
	let s = unsafe { read_mem_str(vmctx, ptr, len) };
	let host = unsafe { &mut *(*vmctx).host };
	if let Some(cb) = host.bindings.rw_log.or(host.log_cb) {
		let ud = host.binding_user_data();
		unsafe { cb(ud, 0, s.as_ptr(), s.len()) };
	}
	crate::coro::record_active_coro_log(&s);
	host.push_log_if_unhooked(s);
}

pub unsafe extern "C" fn host_throw_error(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
	msg_ptr: i32,
	msg_len: i32,
	loc_idx: i32,
) {
	if vmctx.is_null() {
		return;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	let message = unsafe { read_mem_str(vmctx, msg_ptr, msg_len) };
	let ctx = unsafe { &mut *vmctx };
	ctx.trapped.store(1, Ordering::Release);
	let host = unsafe { &mut *ctx.host };
	host.error = Some(JsError {
		name,
		message,
		loc_idx,
	});
}

pub unsafe extern "C" fn host_global_get(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	let host = unsafe { &*(*vmctx).host };
	*host.globals.get(&name).unwrap_or(&VAL_UNDEF)
}

pub unsafe extern "C" fn host_global_set(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
	val: i64,
) {
	if vmctx.is_null() {
		return;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	let host = unsafe { &mut *(*vmctx).host };
	host.globals.insert(name, val);
}

unsafe fn invoke_rw_slot_json(
	vmctx: *mut VmContext,
	f: RwCallFn,
	a0: &str,
	a1: &str,
) -> i64 {
	let (ud, free_buf) = {
		let host = unsafe { &*(*vmctx).host };
		(host.binding_user_data(), host.bindings.free_buf)
	};
	let mut out_ptr: *mut u8 = std::ptr::null_mut();
	let mut out_len: usize = 0;
	let rc = unsafe {
		f(
			ud,
			a0.as_ptr(),
			a0.len(),
			a1.as_ptr(),
			a1.len(),
			&mut out_ptr,
			&mut out_len,
		)
	};
	if rc != 0 || out_ptr.is_null() || out_len == 0 {
		if !out_ptr.is_null()
			&& let Some(free_fn) = free_buf
		{
			unsafe { free_fn(out_ptr, out_len) };
		}
		return VAL_UNDEF;
	}
	let val = {
		let slice = unsafe { std::slice::from_raw_parts(out_ptr, out_len) };
		let ret_str = match std::str::from_utf8(slice) {
			Ok(s) => std::borrow::Cow::Borrowed(s),
			Err(_) => String::from_utf8_lossy(slice),
		};
		unsafe { decode_json_to_val(vmctx, &ret_str) }
	};
	if let Some(free_fn) = free_buf {
		unsafe { free_fn(out_ptr, out_len) };
	}
	val
}

unsafe fn invoke_rw_slot(
	vmctx: *mut VmContext,
	f: RwCallFn,
	arg0: i64,
	arg1: i64,
) -> i64 {
	let a0 = unsafe { encode_val_json(vmctx, arg0) };
	let a1 = unsafe { encode_val_json(vmctx, arg1) };
	unsafe { invoke_rw_slot_json(vmctx, f, &a0, &a1) }
}

unsafe fn invoke_call_n_handler(
	vmctx: *mut VmContext,
	handler: RwCallArgsFn,
	name: &str,
	args_json: &str,
) -> i64 {
	let (ud, free_buf) = {
		let host = unsafe { &*(*vmctx).host };
		(host.binding_user_data(), host.bindings.free_buf)
	};
	let mut out_ptr: *mut u8 = std::ptr::null_mut();
	let mut out_len: usize = 0;
	let rc = unsafe {
		handler(
			ud,
			name.as_ptr(),
			name.len(),
			args_json.as_ptr(),
			args_json.len(),
			&mut out_ptr,
			&mut out_len,
		)
	};
	if rc != 0 || out_ptr.is_null() || out_len == 0 {
		if !out_ptr.is_null()
			&& let Some(free_fn) = free_buf
		{
			unsafe { free_fn(out_ptr, out_len) };
		}
		return VAL_UNDEF;
	}
	let val = {
		let slice = unsafe { std::slice::from_raw_parts(out_ptr, out_len) };
		let ret_str = match std::str::from_utf8(slice) {
			Ok(s) => std::borrow::Cow::Borrowed(s),
			Err(_) => String::from_utf8_lossy(slice),
		};
		unsafe { decode_json_to_val(vmctx, &ret_str) }
	};
	if let Some(free_fn) = free_buf {
		unsafe { free_fn(out_ptr, out_len) };
	}
	val
}

/// Encode `(arg0, arg1)` from the 4-argument `env::global_call` ABI into a JSON
/// argument array for N-argument host dispatch.
///
/// Supports:
/// - Packed JS array in `arg0` with `arg1 == undefined`: `fn([a0, a1, a2, a3, a4])`
/// - Packed JSON array string in `arg0` with `arg1 == undefined`: `fn('["a",2,true]')`
/// - Standard 0/1/2-arg calls: `fn()`, `fn(a0)`, `fn(a0, a1)`
unsafe fn encode_global_call_args_json(vmctx: *const VmContext, arg0: i64, arg1: i64) -> String {
	if arg1 == VAL_UNDEF {
		if arg0 == VAL_UNDEF {
			return "[]".to_owned();
		}
		let hi = ((arg0 as u64) >> 32) as u32;
		if hi == TAG_HI_ARR {
			return unsafe { encode_val_json(vmctx, arg0) };
		}
		if hi == TAG_HI_STR {
			let lo = (arg0 as u64 & 0xffff_ffff) as usize;
			if let Some(len) = unsafe { read_mem_u32(vmctx, lo + 4) } {
				let raw = unsafe { read_mem_str(vmctx, (lo + 8) as i32, len as i32) };
				if parse_json_array_elements(&raw).is_some() {
					return raw.trim().to_owned();
				}
			}
		}
		let a0 = unsafe { encode_val_json(vmctx, arg0) };
		let mut out = String::with_capacity(a0.len() + 2);
		out.push('[');
		out.push_str(&a0);
		out.push(']');
		return out;
	}
	let a0 = unsafe { encode_val_json(vmctx, arg0) };
	let a1 = unsafe { encode_val_json(vmctx, arg1) };
	let mut out = String::with_capacity(a0.len() + a1.len() + 3);
	out.push('[');
	out.push_str(&a0);
	out.push(',');
	out.push_str(&a1);
	out.push(']');
	out
}

/// Dispatch a host global call with an arbitrary JSON array of N arguments.
///
/// When a `call_n_handler` is registered, it receives the full JSON args array.
/// Otherwise, built-in `__rw_log`, `__rw_send_binary`, and the 15 `RwCallFn` slots
/// are invoked (with `args[0]` in `a0` and either `args[1]` or the packed JSON
/// array of `args[1..]` in `a1` when `args.len() > 2`).
pub unsafe fn host_global_call_n(
	vmctx: *mut VmContext,
	name: &str,
	args_json: &str,
) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let args = parse_json_array_elements(args_json).unwrap_or_else(|| {
		let trimmed = args_json.trim();
		if trimmed.is_empty() {
			Vec::new()
		} else {
			vec![trimmed.to_owned()]
		}
	});
	if let Some(val) = unsafe { crate::coro::maybe_handle_coro_call_n(vmctx, name, &args) } {
		return val;
	}
	if let Some(val) = unsafe { crate::wasm_engine::maybe_handle_wasm_call_n(vmctx, name, &args) } {
		return val;
	}
	let packed_array = pack_json_args_array(&args);
	if let Some(handler) = unsafe { (*(*vmctx).host).call_n_handler }
		&& !matches!(
			name,
			"__rw_log"
				| "__rw_send_binary"
				| "__js_f64_to_str"
				| "__js_str_to_f64"
				| "__rw_coro_await_promise"
				| "__rw_tz_offset_min"
		)
		&& !name.starts_with("__js_math_")
		&& rw_slot_for_name(unsafe { &(*(*vmctx).host).bindings }, name).is_none()
	{
		return unsafe { invoke_call_n_handler(vmctx, handler, name, &packed_array) };
	}

	let a0 = args.first().map_or("null", String::as_str).to_owned();
	let a1 = match args.len() {
		0 | 1 => "null".to_owned(),
		2 => args[1].clone(),
		_ => pack_json_args_array(&args[1..]),
	};

	match name {
		"__rw_log" => {
			let (level, body, formatted) = if args.len() >= 2 {
				let lvl_val = unsafe { decode_json_to_val(vmctx, &args[0]) };
				let lvl_str = unsafe { format_js_val(vmctx, lvl_val) };
				let lvl_num = lvl_str.parse::<i32>().unwrap_or(0);
				let mut rest = Vec::with_capacity(args.len() - 1);
				for el in &args[1..] {
					let v = unsafe { decode_json_to_val(vmctx, el) };
					rest.push(unsafe { format_js_val(vmctx, v) });
				}
				let body = rest.join(" ");
				let mut formatted = String::with_capacity(lvl_str.len() + body.len() + 7);
				formatted.push_str("[lvl=");
				formatted.push_str(&lvl_str);
				formatted.push_str("] ");
				formatted.push_str(&body);
				(lvl_num, body, formatted)
			} else if let Some(first) = args.first() {
				let v = unsafe { decode_json_to_val(vmctx, first) };
				let body = unsafe { format_js_val(vmctx, v) };
				(0, body.clone(), body)
			} else {
				(0, String::new(), String::new())
			};
			let host = unsafe { &mut *(*vmctx).host };
			if let Some(cb) = host.bindings.rw_log.or(host.log_cb) {
				let ud = host.binding_user_data();
				unsafe { cb(ud, level, body.as_ptr(), body.len()) };
			}
			crate::coro::record_active_coro_log(&formatted);
			host.push_log_if_unhooked(formatted);
			VAL_UNDEF
		}
		"__rw_send_binary" => {
			let val = unsafe { decode_json_to_val(vmctx, &a0) };
			let bytes = unsafe { decode_binary_arg(vmctx, val) };
			let len = bytes.len() as f64;
			let host = unsafe { &mut *(*vmctx).host };
			if let Some(cb) = host.bindings.rw_send_binary.or(host.send_cb) {
				let ud = host.binding_user_data();
				unsafe { cb(ud, bytes.as_ptr(), bytes.len()) };
			} else {
				// Buffer frames only when no live send callback is installed (unit tests).
				host.binary_frames.push(bytes);
			}
			f64::to_bits(len) as i64
		}
		_ => {
			let slot = unsafe { rw_slot_for_name(&(*(*vmctx).host).bindings, name) };
			if let Some(cb) = slot {
				if args.len() > 2
					&& let Some(handler) = unsafe { (*(*vmctx).host).call_n_handler }
				{
					return unsafe { invoke_call_n_handler(vmctx, handler, name, &packed_array) };
				}
				return unsafe { invoke_rw_slot_json(vmctx, cb, &a0, &a1) };
			}
			VAL_UNDEF
		}
	}
}

fn rw_slot_for_name(bindings: &Js2wasmHostBindings, name: &str) -> Option<RwCallFn> {
	match name {
		"__rw_fetch_async" => bindings.rw_fetch_async,
		"__rw_set_timer" => bindings.rw_set_timer,
		"__rw_clear_timer" => bindings.rw_clear_timer,
		"__rw_now_ms" => bindings.rw_now_ms,
		"__rw_read_file" => bindings.rw_read_file,
		"__rw_random_bytes" => bindings.rw_random_bytes,
		"__rw_cookie_get" => bindings.rw_cookie_get,
		"__rw_cookie_set" => bindings.rw_cookie_set,
		"__rw_storage_get" => bindings.rw_storage_get,
		"__rw_storage_set" => bindings.rw_storage_set,
		"__rw_storage_remove" => bindings.rw_storage_remove,
		"__rw_storage_clear" => bindings.rw_storage_clear,
		"__rw_crypto_digest" => bindings.rw_crypto_digest,
		"__rw_crypto_hmac" => bindings.rw_crypto_hmac,
		"__rw_zlib" => bindings.rw_zlib,
		_ => None,
	}
}

fn is_ecma_whitespace(c: char) -> bool {
	matches!(
		c,
		'\t' | '\n'
			| '\x0b'
			| '\x0c'
			| '\r'
			| ' '
			| '\u{00a0}'
			| '\u{feff}'
			| '\u{2028}'
			| '\u{2029}'
			| '\u{1680}'
			| '\u{2000}'..='\u{200a}'
			| '\u{202f}'
			| '\u{205f}'
			| '\u{3000}'
	)
}

/// ECMA-262 StringToNumber conversion for `TAG_HI_STR` operands in `__to_f64`.
pub fn parse_ecma_str_to_f64(raw: &str) -> f64 {
	let s = raw.trim_matches(is_ecma_whitespace);
	if s.is_empty() {
		return 0.0;
	}
	match s {
		"Infinity" | "+Infinity" => return f64::INFINITY,
		"-Infinity" => return f64::NEG_INFINITY,
		_ => {}
	}
	let parse_radix_f64 = |digits: &str, radix: f64, max_digit: u8, hex: bool| -> f64 {
		if digits.is_empty() {
			return f64::NAN;
		}
		let mut acc = 0.0_f64;
		for b in digits.bytes() {
			let d = if b.is_ascii_digit() {
				b - b'0'
			} else if hex && (b'a'..=b'f').contains(&b) {
				b - b'a' + 10
			} else if hex && (b'A'..=b'F').contains(&b) {
				b - b'A' + 10
			} else {
				return f64::NAN;
			};
			if d >= max_digit {
				return f64::NAN;
			}
			acc = acc * radix + (d as f64);
		}
		acc
	};
	if let Some(rest) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
		return parse_radix_f64(rest, 16.0, 16, true);
	}
	if let Some(rest) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
		return parse_radix_f64(rest, 8.0, 8, false);
	}
	if let Some(rest) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
		return parse_radix_f64(rest, 2.0, 2, false);
	}
	// Reject Rust-only spellings such as "NaN", "inf", "infinity", and underscores.
	let bytes = s.as_bytes();
	let mut i = 0usize;
	if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
		i += 1;
	}
	let mut int_digits = 0usize;
	while i < bytes.len() && bytes[i].is_ascii_digit() {
		int_digits += 1;
		i += 1;
	}
	let mut frac_digits = 0usize;
	if i < bytes.len() && bytes[i] == b'.' {
		i += 1;
		while i < bytes.len() && bytes[i].is_ascii_digit() {
			frac_digits += 1;
			i += 1;
		}
	}
	if int_digits == 0 && frac_digits == 0 {
		return f64::NAN;
	}
	if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
		i += 1;
		if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
			i += 1;
		}
		let mut exp_digits = 0usize;
		while i < bytes.len() && bytes[i].is_ascii_digit() {
			exp_digits += 1;
			i += 1;
		}
		if exp_digits == 0 {
			return f64::NAN;
		}
	}
	if i != bytes.len() {
		return f64::NAN;
	}
	s.parse::<f64>().unwrap_or(f64::NAN)
}

/// Evaluate libm-backed `Math.*` operations for both runner and CLI hosts.
pub fn eval_math_op(name: &str, a: f64, b: f64) -> Option<f64> {
	let v = match name {
		"__js_math_sin" => a.sin(),
		"__js_math_cos" => a.cos(),
		"__js_math_tan" => a.tan(),
		"__js_math_asin" => a.asin(),
		"__js_math_acos" => a.acos(),
		"__js_math_atan" => a.atan(),
		"__js_math_atan2" => a.atan2(b),
		"__js_math_sinh" => a.sinh(),
		"__js_math_cosh" => a.cosh(),
		"__js_math_tanh" => a.tanh(),
		"__js_math_asinh" => a.asinh(),
		"__js_math_acosh" => a.acosh(),
		"__js_math_atanh" => a.atanh(),
		"__js_math_exp" => a.exp(),
		"__js_math_expm1" => a.exp_m1(),
		"__js_math_log" => a.ln(),
		"__js_math_log1p" => a.ln_1p(),
		"__js_math_log2" => a.log2(),
		"__js_math_log10" => a.log10(),
		"__js_math_cbrt" => a.cbrt(),
		"__js_math_pow" => {
			// ECMA-262 Math.pow differs from libm for (+-1)^+-Inf and NaN^0.
			if b == 0.0 {
				1.0
			} else if a.is_nan() || b.is_nan() {
				f64::NAN
			} else if a.abs() == 1.0 && b.is_infinite() {
				f64::NAN
			} else {
				a.powf(b)
			}
		}
		"__js_math_round" => {
			if a.is_nan() || a.is_infinite() || a == 0.0 {
				a
			} else if a < 0.0 && a >= -0.5 {
				-0.0
			} else {
				let f = a.floor();
				if a - f >= 0.5 { f + 1.0 } else { f }
			}
		}
		"__js_math_hypot2" => {
			if a.is_infinite() || b.is_infinite() {
				f64::INFINITY
			} else {
				a.hypot(b)
			}
		}
		"__js_math_random" => {
			use std::sync::atomic::{AtomicU64, Ordering};
			static STATE: AtomicU64 = AtomicU64::new(0);
			let mut x = STATE.load(Ordering::Relaxed);
			if x == 0 {
				let seed = std::time::SystemTime::now()
					.duration_since(std::time::UNIX_EPOCH)
					.map(|d| d.as_nanos() as u64)
					.unwrap_or(0x9e37_79b9_7f4a_7c15);
				x = seed ^ ((&x as *const u64 as u64).rotate_left(17)) | 1;
			}
			// SplitMix64 step into 53-bit uniform [0, 1).
			x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
			STATE.store(x, Ordering::Relaxed);
			let mut z = x;
			z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
			z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
			z ^= z >> 31;
			((z >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
		}
		_ => return None,
	};
	Some(v)
}

/// Compute host local timezone offset matching ECMAScript `Date.prototype.getTimezoneOffset`
/// (`UTC - local`, in minutes) via POSIX `localtime_r`.
#[cfg(unix)]
pub fn host_tz_offset_min(ms: f64) -> i32 {
	#[repr(C)]
	#[derive(Default)]
	struct Tm {
		tm_sec: i32,
		tm_min: i32,
		tm_hour: i32,
		tm_mday: i32,
		tm_mon: i32,
		tm_year: i32,
		tm_wday: i32,
		tm_yday: i32,
		tm_isdst: i32,
		tm_gmtoff: isize,
		tm_zone: *const i8,
	}
	unsafe extern "C" {
		fn localtime_r(timep: *const i64, result: *mut Tm) -> *mut Tm;
	}
	let secs = if ms.is_finite() {
		(ms / 1000.0).floor() as i64
	} else {
		std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map(|d| d.as_secs() as i64)
			.unwrap_or(0)
	};
	let mut tm = Tm::default();
	let res = unsafe { localtime_r(&secs, &mut tm) };
	if res.is_null() {
		0
	} else {
		(-(tm.tm_gmtoff / 60)) as i32
	}
}

#[cfg(not(unix))]
pub fn host_tz_offset_min(_ms: f64) -> i32 {
	0
}

pub unsafe extern "C" fn host_global_call(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
	arg0: i64,
	arg1: i64,
) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	if let Some(val) = unsafe { crate::coro::maybe_handle_coro_call(vmctx, &name, arg0, arg1) } {
		return val;
	}
	if let Some(val) = unsafe { crate::wasm_engine::maybe_handle_wasm_call(vmctx, &name, arg0, arg1) }
	{
		return val;
	}
	if let Some(v) = eval_math_op(&name, f64::from_bits(arg0 as u64), f64::from_bits(arg1 as u64)) {
		return f64::to_bits(v) as i64;
	}
	match name.as_str() {
		"__rw_new_function" | "__rw_new_async_function" => {
			let is_async = name == "__rw_new_async_function";
			let mut str_args = Vec::new();
			let bits = arg0 as u64;
			let hi = (bits >> 32) as u32;
			if hi == TAG_HI_ARR {
				let lo = (bits & 0xffff_ffff) as usize;
				let len = unsafe { read_mem_u32(vmctx, lo + 4) }.unwrap_or(0) as usize;
				let items = unsafe { read_mem_u32(vmctx, lo + 12) }.unwrap_or(0) as usize;
				for i in 0..len {
					if let Some(el) = unsafe { read_mem_u64(vmctx, items + i * 8) } {
						str_args.push(unsafe { format_js_val(vmctx, el as i64) });
					}
				}
			} else if arg0 != VAL_UNDEF {
				str_args.push(unsafe { format_js_val(vmctx, arg0) });
				if arg1 != VAL_UNDEF {
					str_args.push(unsafe { format_js_val(vmctx, arg1) });
				}
			}
			let sess = crate::wasm_engine::active_session_ptr();
			if sess.is_null() {
				return VAL_UNDEF;
			}
			match unsafe { (*sess).eval_new_function_async(&str_args, is_async) } {
				Ok(val) => val,
				Err(err) => {
					let msg = err.strip_prefix("SyntaxError: ").unwrap_or(&err);
					unsafe { alloc_js_str(vmctx, msg) }.unwrap_or(VAL_UNDEF)
				}
			}
		}
		"__rw_compile_eval_with" => {
			let src = unsafe { format_js_val(vmctx, arg0) };
			let has_with = arg1 != 0;
			let sess = crate::wasm_engine::active_session_ptr();
			if sess.is_null() {
				return VAL_UNDEF;
			}
			match unsafe { (*sess).eval_compile_with(&src, has_with) } {
				Ok(val) => val,
				Err(err) => {
					let mut msg = String::with_capacity(15 + err.len());
					msg.push_str("[rw-eval-with] ");
					msg.push_str(&err);
					let host = unsafe { &mut *(*vmctx).host };
					if let Some(cb) = host.bindings.rw_log.or(host.log_cb) {
						let ud = host.binding_user_data();
						unsafe { cb(ud, 3, msg.as_ptr(), msg.len()) };
					}
					host.push_log_if_unhooked(msg);
					VAL_UNDEF
				}
			}
		}
		"__rw_call_n" => {
			let target_name = unsafe { format_js_val(vmctx, arg0) };
			let args_json = unsafe { encode_val_json(vmctx, arg1) };
			unsafe { host_global_call_n(vmctx, &target_name, &args_json) }
		}
		"__js_f64_to_str" => {
			let s = format_ecma_f64(f64::from_bits(arg0 as u64));
			unsafe { alloc_js_str(vmctx, &s) }.unwrap_or(VAL_UNDEF)
		}
		"__js_str_to_f64" => {
			let s = unsafe { format_js_val(vmctx, arg0) };
			f64::to_bits(parse_ecma_str_to_f64(&s)) as i64
		}
		"__rw_tz_offset_min" => {
			let override_off = unsafe { (*(*vmctx).host).tz_offset_override_min };
			let min = if let Some(off) = override_off {
				off
			} else {
				let ms = f64::from_bits(arg0 as u64);
				host_tz_offset_min(ms)
			};
			f64::to_bits(min as f64) as i64
		}
		"__rw_format_stack" => {
			let sess = crate::wasm_engine::active_session_ptr();
			let depth = unsafe { read_mem_u32(vmctx, 16) }.unwrap_or(0) as usize;
			if depth == 0 {
				return VAL_UNDEF;
			}
			let count = depth.min(16);
			let mut out = String::with_capacity(count * 20);
			for i in 0..count {
				let logical = depth - 1 - i;
				let slot = logical % 48;
				let tidx = unsafe { read_mem_u32(vmctx, 128 + slot * 8) }.unwrap_or(0);
				if !sess.is_null() {
					if let Some(desc) = unsafe { (*sess).describe_table_idx(tidx) } {
						out.push_str("\n    at ");
						out.push_str(&desc);
						continue;
					}
				}
				out.push_str("\n    at fn#");
				push_usize_dec(&mut out, tidx as usize);
			}
			if out.is_empty() {
				VAL_UNDEF
			} else {
				unsafe { alloc_js_str(vmctx, &out) }.unwrap_or(VAL_UNDEF)
			}
		}
		"__rw_utf8_encode" => {
			let bits = arg0 as u64;
			let hi = (bits >> 32) as u32;
			if hi == TAG_HI_STR {
				let lo = (bits & 0xffff_ffff) as usize;
				let byte_len = unsafe { read_mem_u32(vmctx, lo + 4) }.unwrap_or(0) as usize;
				let raw_bytes: Vec<u8> = unsafe {
					let ctx = &*vmctx;
					if lo.checked_add(8).and_then(|s| s.checked_add(byte_len)).is_some_and(|e| e <= ctx.mem_len) {
						std::slice::from_raw_parts(ctx.mem_ptr.add(lo + 8), byte_len).to_vec()
					} else {
						Vec::new()
					}
				};
				let out_bytes = if std::str::from_utf8(&raw_bytes).is_ok() {
					raw_bytes
				} else {
					let mut clean = Vec::with_capacity(raw_bytes.len());
					let mut i = 0;
					while i < raw_bytes.len() {
						if i + 2 < raw_bytes.len()
							&& raw_bytes[i] == 0xed
							&& (raw_bytes[i + 1] & 0xe0) == 0xa0
							&& (raw_bytes[i + 2] & 0xc0) == 0x80
						{
							clean.extend_from_slice(&[0xef, 0xbf, 0xbd]);
							i += 3;
						} else {
							clean.push(raw_bytes[i]);
							i += 1;
						}
					}
					clean
				};
				unsafe { alloc_js_uint8array(vmctx, &out_bytes) }.unwrap_or(VAL_UNDEF)
			} else {
				let s = unsafe { format_js_val(vmctx, arg0) };
				unsafe { alloc_js_uint8array(vmctx, s.as_bytes()) }.unwrap_or(VAL_UNDEF)
			}
		}
		"__rw_take_staged_text" => {
			let id = f64::from_bits(arg0 as u64) as u64;
			let bytes_opt = {
				let host = unsafe { &mut *(*vmctx).host };
				host.take_staged_bytes(id)
			};
			let Some(bytes) = bytes_opt else {
				return VAL_UNDEF;
			};
			let slice = if bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf {
				&bytes[3..]
			} else {
				bytes.as_slice()
			};
			let text = match std::str::from_utf8(slice) {
				Ok(s) => std::borrow::Cow::Borrowed(s),
				Err(_) => String::from_utf8_lossy(slice),
			};
			unsafe { alloc_js_str(vmctx, &text) }.unwrap_or(VAL_UNDEF)
		}
		"__rw_take_staged_bytes" => {
			let id = f64::from_bits(arg0 as u64) as u64;
			let bytes_opt = {
				let host = unsafe { &mut *(*vmctx).host };
				host.take_staged_bytes(id)
			};
			let Some(bytes) = bytes_opt else {
				return VAL_UNDEF;
			};
			unsafe { alloc_js_uint8array(vmctx, &bytes) }.unwrap_or(VAL_UNDEF)
		}
		"__rw_clone_staged_bytes" => {
			let id = f64::from_bits(arg0 as u64) as u64;
			let host = unsafe { &mut *(*vmctx).host };
			if let Some(cloned) = host.staged_bodies.get(&id).cloned() {
				let new_id = host.stage_bytes(&cloned);
				f64::to_bits(new_id as f64) as i64
			} else {
				f64::to_bits(0.0) as i64
			}
		}
		"__rw_drop_staged_bytes" => {
			let id = f64::from_bits(arg0 as u64) as u64;
			let host = unsafe { &mut *(*vmctx).host };
			host.drop_staged_bytes(id);
			VAL_UNDEF
		}
		"__rw_utf8_decode" => {
			let bits = arg0 as u64;
			let hi = (bits >> 32) as u32;
			let lo = (bits & 0xffff_ffff) as u32;
			if hi == TAG_HI_STR {
				return arg0;
			}
			let flags = if arg1 != VAL_UNDEF {
				f64::from_bits(arg1 as u64) as u32
			} else {
				0
			};
			let ignore_bom = (flags & 1) != 0;
			let fatal = (flags & 2) != 0;
			let raw_bytes: Option<Vec<u8>> = match hi {
				TAG_HI_TA => unsafe { read_typed_array_slice(vmctx, lo as usize) }.map(<[u8]>::to_vec),
				TAG_HI_ARRAYBUF => unsafe { read_arraybuf_slice(vmctx, lo as usize) }.map(<[u8]>::to_vec),
				_ => None,
			};
			let Some(bytes) = raw_bytes else {
				return VAL_UNDEF;
			};
			let slice = if !ignore_bom
				&& bytes.len() >= 3
				&& bytes[0] == 0xef
				&& bytes[1] == 0xbb
				&& bytes[2] == 0xbf
			{
				&bytes[3..]
			} else {
				bytes.as_slice()
			};
			if fatal {
				match std::str::from_utf8(slice) {
					Ok(s) => unsafe { alloc_js_str(vmctx, s) }.unwrap_or(VAL_UNDEF),
					Err(_) => VAL_NULL,
				}
			} else {
				let s = match std::str::from_utf8(slice) {
					Ok(s) => std::borrow::Cow::Borrowed(s),
					Err(_) => String::from_utf8_lossy(slice),
				};
				unsafe { alloc_js_str(vmctx, &s) }.unwrap_or(VAL_UNDEF)
			}
		}
		"__rw_gc_if_needed" => {
			let threshold_mb = if arg0 != VAL_UNDEF {
				let v = f64::from_bits(arg0 as u64);
				if v.is_finite() && v > 0.0 { v } else { 144.0 }
			} else {
				144.0
			};
			let threshold_bytes = (threshold_mb * 1024.0 * 1024.0) as usize;
			let Some(stack_top) = active_stack_top() else {
				return f64::to_bits(0.0) as i64;
			};
			let host = unsafe { &mut *(*vmctx).host };
			if host.oom_poisoned {
				return f64::to_bits(0.0) as i64;
			}
			let Ok((_, heap_end)) = crate::gc::heap_bounds(&host.mem_backing) else {
				return f64::to_bits(0.0) as i64;
			};
			if heap_end < threshold_bytes {
				return f64::to_bits(0.0) as i64;
			}
			let roots: Vec<i64> = host
				.globals
				.values()
				.chain(host.gc_roots.iter())
				.copied()
				.collect();
			let freed = unsafe { gc_with_saved_regs(&mut host.mem_backing, &roots, stack_top) };
			f64::to_bits(freed as f64) as i64
		}
		"__rw_date_now_ms" => {
			let ms = std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map(|d| d.as_secs_f64() * 1000.0)
				.unwrap_or(0.0);
			f64::to_bits(ms) as i64
		}
		"__rw_now_ms" => {
			if let Some(cb) = unsafe { (*(*vmctx).host).bindings.rw_now_ms } {
				return unsafe { invoke_rw_slot(vmctx, cb, arg0, arg1) };
			}
			let ms = std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map(|d| d.as_secs_f64() * 1000.0)
				.unwrap_or(0.0);
			f64::to_bits(ms) as i64
		}
		"__rw_log" => {
			let (level, body, formatted) = if arg1 != VAL_UNDEF {
				let lvl_str = unsafe { format_js_val(vmctx, arg0) };
				let lvl_num = lvl_str.parse::<i32>().unwrap_or(0);
				let body = unsafe { format_js_val(vmctx, arg1) };
				let mut formatted = String::with_capacity(lvl_str.len() + body.len() + 7);
				formatted.push_str("[lvl=");
				formatted.push_str(&lvl_str);
				formatted.push_str("] ");
				formatted.push_str(&body);
				(lvl_num, body, formatted)
			} else {
				let body = unsafe { format_js_val(vmctx, arg0) };
				(0, body.clone(), body)
			};
			let host = unsafe { &mut *(*vmctx).host };
			if let Some(cb) = host.bindings.rw_log.or(host.log_cb) {
				let ud = host.binding_user_data();
				unsafe { cb(ud, level, body.as_ptr(), body.len()) };
			}
			crate::coro::record_active_coro_log(&formatted);
			host.push_log_if_unhooked(formatted);
			VAL_UNDEF
		}
		"__rw_send_binary" => {
			let bytes = unsafe { decode_binary_arg(vmctx, arg0) };
			let len = bytes.len() as f64;
			let host = unsafe { &mut *(*vmctx).host };
			if let Some(cb) = host.bindings.rw_send_binary.or(host.send_cb) {
				let ud = host.binding_user_data();
				unsafe { cb(ud, bytes.as_ptr(), bytes.len()) };
			} else {
				// Buffer frames only when no live send callback is installed (unit tests).
				host.binary_frames.push(bytes);
			}
			f64::to_bits(len) as i64
		}
		_ => {
			// For packed N-argument JSON array strings (or arrays when call_n_handler is set),
			// decode all elements and forward them through the N-arg path.
			let is_packed_str = arg1 == VAL_UNDEF
				&& ((arg0 as u64) >> 32) as u32 == TAG_HI_STR
				&& {
					let lo = (arg0 as u64 & 0xffff_ffff) as usize;
					unsafe { read_mem_u32(vmctx, lo + 4) }
						.map(|len| {
							let raw = unsafe { read_mem_str(vmctx, (lo + 8) as i32, len as i32) };
							parse_json_array_elements(&raw).is_some()
						})
						.unwrap_or(false)
				};
			if is_packed_str {
				let args_json = unsafe { encode_global_call_args_json(vmctx, arg0, arg1) };
				return unsafe { host_global_call_n(vmctx, &name, &args_json) };
			}

			if let Some(cb) = unsafe { rw_slot_for_name(&(*(*vmctx).host).bindings, &name) } {
				return unsafe { invoke_rw_slot(vmctx, cb, arg0, arg1) };
			}
			if let Some(handler) = unsafe { (*(*vmctx).host).call_n_handler } {
				let args_json = unsafe { encode_global_call_args_json(vmctx, arg0, arg1) };
				return unsafe { invoke_call_n_handler(vmctx, handler, &name, &args_json) };
			}
			VAL_UNDEF
		}
	}
}

// ---------------------------------------------------------------------------
// `env::vdom_*` dispatch entries (routed through `Js2wasmHostBindings`)
// ---------------------------------------------------------------------------

unsafe fn writable_mem_slice(vmctx: *mut VmContext, ptr: i32, max_len: usize) -> Option<(*mut u8, usize)> {
	if vmctx.is_null() || ptr < 0 {
		return None;
	}
	let ctx = unsafe { &mut *vmctx };
	let start = ptr as usize;
	if start > ctx.mem_len {
		return None;
	}
	let avail = ctx.mem_len - start;
	let cap = max_len.min(avail);
	Some((unsafe { ctx.mem_ptr.add(start) }, cap))
}

pub unsafe extern "C" fn host_vdom_get_by_id(
	vmctx: *mut VmContext,
	ptr: i32,
	len: i32,
) -> i32 {
	if vmctx.is_null() {
		return 0;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_get_by_id else {
		return 0;
	};
	let slice = unsafe { read_mem_slice(vmctx, ptr, len) };
	unsafe { cb(host.binding_user_data(), slice.as_ptr(), slice.len()) }
}

pub unsafe extern "C" fn host_vdom_create_el(
	vmctx: *mut VmContext,
	ptr: i32,
	len: i32,
) -> i32 {
	if vmctx.is_null() {
		return 0;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_create_el else {
		return 0;
	};
	let slice = unsafe { read_mem_slice(vmctx, ptr, len) };
	unsafe { cb(host.binding_user_data(), slice.as_ptr(), slice.len()) }
}

pub unsafe extern "C" fn host_vdom_append_child(
	vmctx: *mut VmContext,
	parent_id: i32,
	child_id: i32,
) -> i32 {
	if vmctx.is_null() {
		return 0;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_append_child else {
		return 0;
	};
	unsafe { cb(host.binding_user_data(), parent_id, child_id) }
}

pub unsafe extern "C" fn host_vdom_set_text(
	vmctx: *mut VmContext,
	node_id: i32,
	ptr: i32,
	len: i32,
) {
	if vmctx.is_null() {
		return;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_set_text else {
		return;
	};
	let slice = unsafe { read_mem_slice(vmctx, ptr, len) };
	unsafe { cb(host.binding_user_data(), node_id, slice.as_ptr(), slice.len()) };
}

pub unsafe extern "C" fn host_vdom_get_text(
	vmctx: *mut VmContext,
	node_id: i32,
	out_ptr: i32,
	max_len: i32,
) -> i32 {
	if vmctx.is_null() || max_len < 0 {
		return 0;
	}
	let (cb, ud) = {
		let host = unsafe { &*(*vmctx).host };
		(host.bindings.vdom_get_text, host.binding_user_data())
	};
	let Some(cb) = cb else {
		return 0;
	};
	let Some((dst, cap)) = (unsafe { writable_mem_slice(vmctx, out_ptr, max_len as usize) }) else {
		return 0;
	};
	unsafe { cb(ud, node_id, dst, cap) }
}

pub unsafe extern "C" fn host_vdom_set_attr(
	vmctx: *mut VmContext,
	node_id: i32,
	k_ptr: i32,
	k_len: i32,
	v_ptr: i32,
	v_len: i32,
) {
	if vmctx.is_null() {
		return;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_set_attr else {
		return;
	};
	let key = unsafe { read_mem_slice(vmctx, k_ptr, k_len) };
	let val = unsafe { read_mem_slice(vmctx, v_ptr, v_len) };
	unsafe {
		cb(
			host.binding_user_data(),
			node_id,
			key.as_ptr(),
			key.len(),
			val.as_ptr(),
			val.len(),
		)
	};
}

pub unsafe extern "C" fn host_vdom_get_attr(
	vmctx: *mut VmContext,
	node_id: i32,
	k_ptr: i32,
	k_len: i32,
	out_ptr: i32,
	max_len: i32,
) -> i32 {
	if vmctx.is_null() || max_len < 0 {
		return 0;
	}
	let (cb, ud) = {
		let host = unsafe { &*(*vmctx).host };
		(host.bindings.vdom_get_attr, host.binding_user_data())
	};
	let Some(cb) = cb else {
		return 0;
	};
	let raw_key = unsafe { read_mem_slice(vmctx, k_ptr, k_len) };
	let mut stack_key = [0u8; 64];
	let key_owned;
	let key: &[u8] = if raw_key.len() <= stack_key.len() {
		let n = raw_key.len();
		stack_key[..n].copy_from_slice(raw_key);
		&stack_key[..n]
	} else {
		key_owned = raw_key.to_vec();
		&key_owned
	};
	let Some((dst, cap)) = (unsafe { writable_mem_slice(vmctx, out_ptr, max_len as usize) }) else {
		return 0;
	};
	unsafe { cb(ud, node_id, key.as_ptr(), key.len(), dst, cap) }
}

pub unsafe extern "C" fn host_vdom_add_listener(
	vmctx: *mut VmContext,
	node_id: i32,
	ev_ptr: i32,
	ev_len: i32,
	cb_idx: i32,
) {
	if vmctx.is_null() {
		return;
	}
	let host = unsafe { &*(*vmctx).host };
	let Some(cb) = host.bindings.vdom_add_listener else {
		return;
	};
	let ev = unsafe { read_mem_slice(vmctx, ev_ptr, ev_len) };
	unsafe { cb(host.binding_user_data(), node_id, ev.as_ptr(), ev.len(), cb_idx) };
}

#[inline]
fn ext_mem_view_for_id(mem_id: i32) -> Option<(*mut u8, usize)> {
	if mem_id <= 0 {
		return None;
	}
	let sess_ptr = crate::wasm_engine::active_session_ptr();
	if sess_ptr.is_null() {
		return None;
	}
	let rt = unsafe { (*sess_ptr).wasm_runtime_mut() };
	rt.ext_mem_view(mem_id as usize)
}

#[inline]
fn ecma_to_i32(f: f64) -> i32 {
	if !f.is_finite() || f == 0.0 {
		return 0;
	}
	let t = f.trunc().rem_euclid(4_294_967_296.0);
	(t as u32) as i32
}

#[inline]
fn ecma_clamp_u8_even(f: f64) -> u8 {
	if f.is_nan() || f <= 0.0 {
		return 0;
	}
	if f >= 255.0 {
		return 255;
	}
	f.round_ties_even() as u8
}

/// Zero-copy read from an external-backed `ArrayBuffer` (Wasmtime linear memory).
pub unsafe extern "C" fn host_ext_ab_read(
	_vmctx: *mut VmContext,
	mem_id: i32,
	byte_off: i32,
	kind: i32,
	le: i32,
) -> i64 {
	let nan_bits = f64::NAN.to_bits() as i64;
	if byte_off < 0 {
		return nan_bits;
	}
	let Some((ptr, view_len)) = ext_mem_view_for_id(mem_id) else {
		return nan_bits;
	};
	if ptr.is_null() {
		return nan_bits;
	}
	let off = byte_off as usize;
	match kind {
		// U8 (0) / U8C (8)
		0 | 8 => {
			if off.checked_add(1).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let b = unsafe { *ptr.add(off) };
			(b as f64).to_bits() as i64
		}
		// I8 (1)
		1 => {
			if off.checked_add(1).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let b = unsafe { *ptr.add(off) } as i8;
			(b as f64).to_bits() as i64
		}
		// U16 (2)
		2 => {
			if off.checked_add(2).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u16) };
			let v = if le != 0 {
				u16::from_le(raw)
			} else {
				u16::from_be(raw)
			};
			(v as f64).to_bits() as i64
		}
		// I16 (3)
		3 => {
			if off.checked_add(2).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u16) };
			let v = if le != 0 {
				u16::from_le(raw)
			} else {
				u16::from_be(raw)
			} as i16;
			(v as f64).to_bits() as i64
		}
		// U32 (4)
		4 => {
			if off.checked_add(4).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u32) };
			let v = if le != 0 {
				u32::from_le(raw)
			} else {
				u32::from_be(raw)
			};
			(v as f64).to_bits() as i64
		}
		// I32 (5)
		5 => {
			if off.checked_add(4).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u32) };
			let v = if le != 0 {
				u32::from_le(raw)
			} else {
				u32::from_be(raw)
			} as i32;
			(v as f64).to_bits() as i64
		}
		// F32 (6)
		6 => {
			if off.checked_add(4).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u32) };
			let bits = if le != 0 {
				u32::from_le(raw)
			} else {
				u32::from_be(raw)
			};
			let f = f32::from_bits(bits) as f64;
			if f.is_nan() {
				nan_bits
			} else {
				f.to_bits() as i64
			}
		}
		// F64 (7)
		7 => {
			if off.checked_add(8).is_none_or(|e| e > view_len) {
				return nan_bits;
			}
			let raw = unsafe { std::ptr::read_unaligned(ptr.add(off) as *const u64) };
			let bits = if le != 0 {
				u64::from_le(raw)
			} else {
				u64::from_be(raw)
			};
			let f = f64::from_bits(bits);
			if f.is_nan() {
				nan_bits
			} else {
				f.to_bits() as i64
			}
		}
		_ => nan_bits,
	}
}

/// Zero-copy write into an external-backed `ArrayBuffer` (Wasmtime linear memory).
/// `val` is an `f64` bit pattern already coerced via `fn_to_f64`.
pub unsafe extern "C" fn host_ext_ab_write(
	_vmctx: *mut VmContext,
	mem_id: i32,
	byte_off: i32,
	kind: i32,
	le: i32,
	val: i64,
) {
	if byte_off < 0 {
		return;
	}
	let Some((ptr, view_len)) = ext_mem_view_for_id(mem_id) else {
		return;
	};
	if ptr.is_null() {
		return;
	}
	let off = byte_off as usize;
	let f = f64::from_bits(val as u64);
	match kind {
		// U8 (0) / I8 (1)
		0 | 1 => {
			if off.checked_add(1).is_some_and(|e| e <= view_len) {
				unsafe { *ptr.add(off) = ecma_to_i32(f) as u8 };
			}
		}
		// U8C (8)
		8 => {
			if off.checked_add(1).is_some_and(|e| e <= view_len) {
				unsafe { *ptr.add(off) = ecma_clamp_u8_even(f) };
			}
		}
		// U16 (2) / I16 (3)
		2 | 3 => {
			if off.checked_add(2).is_some_and(|e| e <= view_len) {
				let v = ecma_to_i32(f) as u16;
				let raw = if le != 0 { v.to_le() } else { v.to_be() };
				unsafe { std::ptr::write_unaligned(ptr.add(off) as *mut u16, raw) };
			}
		}
		// U32 (4) / I32 (5)
		4 | 5 => {
			if off.checked_add(4).is_some_and(|e| e <= view_len) {
				let v = ecma_to_i32(f) as u32;
				let raw = if le != 0 { v.to_le() } else { v.to_be() };
				unsafe { std::ptr::write_unaligned(ptr.add(off) as *mut u32, raw) };
			}
		}
		// F32 (6)
		6 => {
			if off.checked_add(4).is_some_and(|e| e <= view_len) {
				let v = (f as f32).to_bits();
				let raw = if le != 0 { v.to_le() } else { v.to_be() };
				unsafe { std::ptr::write_unaligned(ptr.add(off) as *mut u32, raw) };
			}
		}
		// F64 (7)
		7 => {
			if off.checked_add(8).is_some_and(|e| e <= view_len) {
				let v = f.to_bits();
				let raw = if le != 0 { v.to_le() } else { v.to_be() };
				unsafe { std::ptr::write_unaligned(ptr.add(off) as *mut u64, raw) };
			}
		}
		_ => {}
	}
}

/// Bulk copy bytes from an external-backed `ArrayBuffer` into `js2wasm` linear memory
/// (used by `ArrayBuffer.prototype.slice` and `TypedArray.prototype.slice`).
pub unsafe extern "C" fn host_ext_ab_copy_to_js(
	vmctx: *mut VmContext,
	mem_id: i32,
	src_off: i32,
	dst_js_ptr: i32,
	len: i32,
) {
	if vmctx.is_null() || src_off < 0 || dst_js_ptr < 0 || len <= 0 {
		return;
	}
	let Some((src_ptr, view_len)) = ext_mem_view_for_id(mem_id) else {
		return;
	};
	if src_ptr.is_null() {
		return;
	}
	let soff = src_off as usize;
	let doff = dst_js_ptr as usize;
	let n = len as usize;
	let ctx = unsafe { &*vmctx };
	if soff.checked_add(n).is_none_or(|e| e > view_len) {
		return;
	}
	if doff.checked_add(n).is_none_or(|e| e > ctx.mem_len) {
		return;
	}
	unsafe {
		std::ptr::copy_nonoverlapping(src_ptr.add(soff), ctx.mem_ptr.add(doff), n);
	}
}
