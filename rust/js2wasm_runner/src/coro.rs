//! Stackful green-thread coroutine runtime and scheduler for `js2wasm_runner`.
//!
//! Each coroutine owns a dedicated page-aligned native stack (with a `PROT_NONE`
//! guard page at the bottom) and a `SavedRegs` register snapshot. Suspending
//! saves the callee-saved registers, stack pointer, return address, `mxcsr`,
//! and x87 control word directly in place via `coro_switch`, preserving the
//! entire Cranelift JIT call stack across host round-trips (permission prompts,
//! notification permission, modal dialogs, `beforeunload`, file pickers, timers,
//! and async fetches) without blocking the worker thread.

use std::cell::Cell;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, VecDeque};
use std::ffi::{CString, c_char, c_void};
#[cfg(unix)]
use std::ffi::c_int;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use js2wasm::compile_js_to_wasm;

use crate::Js2wasmSession;
use crate::jit::compile_into_jit;
use crate::runtime::{
	HostState, TRAP_TERMINATED, VAL_UNDEF, VmContext, decode_json_to_val, encode_val_json,
	format_js_val,
};
use crate::wasm::parse_module;

/// Unique identifier for a coroutine within a scheduler/session.
pub type CoroId = u64;

/// Unique identifier for an in-flight host round-trip awaiting a browser reply.
pub type CallId = u64;

/// Default usable stack size per coroutine (512 KiB, demand-paged).
pub const DEFAULT_STACK_SIZE: usize = 512 * 1024;

/// OS page size used for stack alignment and the guard page.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const PAGE_SIZE: usize = 16384;
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
const PAGE_SIZE: usize = 4096;

/// Lifecycle state of a coroutine. Values are part of the C ABI.
#[repr(i32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoroStatus {
	Ready = 0,
	Running = 1,
	Suspended = 2,
	Done = 3,
	Error = 4,
	Killed = 5,
}

/// Reason a coroutine yielded control back to the scheduler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SuspendReason {
	/// Cooperative yield back to the ready queue.
	Yield,
	/// Sleeping in the timer wheel until `wake_at`.
	Sleep { wake_at: Instant },
	/// Waiting on an external host/browser round-trip identified by `call_id`.
	HostCall {
		call_id: CallId,
		kind: String,
		arg_json: String,
	},
}

/// Outcome of a single `coro_resume` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeResult {
	Done(String),
	Suspended(SuspendReason),
	Error(String),
}

/// Outbound host round-trip request emitted when a coroutine suspends on
/// `coro_await_host`. The C11 worker forwards this to the browser and later
/// delivers the reply via `js2wasm_session_answer_host_call`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingHostCall {
	pub call_id: CallId,
	pub coro_id: CoroId,
	pub kind: String,
	pub arg_json: String,
}

// ---------------------------------------------------------------------------
// Native stack allocation (mmap on Unix, VirtualAlloc on Windows)
// ---------------------------------------------------------------------------

#[cfg(unix)]
const PROT_NONE: c_int = 0;
#[cfg(unix)]
const PROT_READ: c_int = 1;
#[cfg(unix)]
const PROT_WRITE: c_int = 2;
#[cfg(unix)]
const MAP_PRIVATE: c_int = 0x02;
#[cfg(all(
	unix,
	any(
		target_os = "macos",
		target_os = "ios",
		target_os = "freebsd",
		target_os = "openbsd",
		target_os = "netbsd",
		target_os = "dragonfly"
	)
))]
const MAP_ANONYMOUS: c_int = 0x1000;
#[cfg(all(
	unix,
	not(any(
		target_os = "macos",
		target_os = "ios",
		target_os = "freebsd",
		target_os = "openbsd",
		target_os = "netbsd",
		target_os = "dragonfly"
	))
))]
const MAP_ANONYMOUS: c_int = 0x20;
#[cfg(unix)]
const MAP_FAILED: *mut c_void = !0usize as *mut c_void;

#[cfg(unix)]
unsafe extern "C" {
	fn mmap(
		addr: *mut c_void,
		length: usize,
		prot: c_int,
		flags: c_int,
		fd: c_int,
		offset: isize,
	) -> *mut c_void;
	fn mprotect(addr: *mut c_void, len: usize, prot: c_int) -> c_int;
	fn munmap(addr: *mut c_void, length: usize) -> c_int;
}

#[cfg(windows)]
const MEM_COMMIT: u32 = 0x1000;
#[cfg(windows)]
const MEM_RESERVE: u32 = 0x2000;
#[cfg(windows)]
const MEM_RELEASE: u32 = 0x8000;
#[cfg(windows)]
const PAGE_NOACCESS: u32 = 0x01;
#[cfg(windows)]
const PAGE_READWRITE: u32 = 0x04;

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
	fn VirtualAlloc(
		lp_address: *mut c_void,
		dw_size: usize,
		fl_allocation_type: u32,
		fl_protect: u32,
	) -> *mut c_void;
	fn VirtualProtect(
		lp_address: *mut c_void,
		dw_size: usize,
		fl_new_protect: u32,
		lpfl_old_protect: *mut u32,
	) -> i32;
	fn VirtualFree(lp_address: *mut c_void, dw_size: usize, dw_free_type: u32) -> i32;
}

struct CoroStack {
	base: *mut u8,
	total_size: usize,
	usable_top: *mut u8,
}

// Stack memory is uniquely owned by a single `Coroutine` and only accessed
// while that coroutine is resumed on the scheduler thread.
unsafe impl Send for CoroStack {}

impl CoroStack {
	#[cfg(unix)]
	fn new(requested_bytes: usize) -> Result<Self, String> {
		let aligned = (requested_bytes.max(16 * 1024) + PAGE_SIZE - 1) & !(PAGE_SIZE - 1);
		let total_size = PAGE_SIZE + aligned;
		let raw = unsafe {
			mmap(
				std::ptr::null_mut(),
				total_size,
				PROT_READ | PROT_WRITE,
				MAP_PRIVATE | MAP_ANONYMOUS,
				-1,
				0,
			)
		};
		if raw == MAP_FAILED || raw.is_null() {
			return Err("mmap failed while allocating coroutine stack".to_owned());
		}
		if unsafe { mprotect(raw, PAGE_SIZE, PROT_NONE) } != 0 {
			unsafe { munmap(raw, total_size) };
			return Err("mprotect failed while installing coroutine guard page".to_owned());
		}
		let base = raw as *mut u8;
		let usable_top = unsafe { base.add(total_size) };
		Ok(Self {
			base,
			total_size,
			usable_top,
		})
	}

	#[cfg(windows)]
	fn new(requested_bytes: usize) -> Result<Self, String> {
		let aligned = (requested_bytes.max(16 * 1024) + PAGE_SIZE - 1) & !(PAGE_SIZE - 1);
		let total_size = PAGE_SIZE + aligned;
		let raw = unsafe {
			VirtualAlloc(
				std::ptr::null_mut(),
				total_size,
				MEM_COMMIT | MEM_RESERVE,
				PAGE_READWRITE,
			)
		};
		if raw.is_null() {
			return Err("VirtualAlloc failed while allocating coroutine stack".to_owned());
		}
		let mut old_protect: u32 = 0;
		if unsafe { VirtualProtect(raw, PAGE_SIZE, PAGE_NOACCESS, &mut old_protect) } == 0 {
			unsafe { VirtualFree(raw, 0, MEM_RELEASE) };
			return Err("VirtualProtect failed while installing coroutine guard page".to_owned());
		}
		let base = raw as *mut u8;
		let usable_top = unsafe { base.add(total_size) };
		Ok(Self {
			base,
			total_size,
			usable_top,
		})
	}
}

impl Drop for CoroStack {
	fn drop(&mut self) {
		if !self.base.is_null() && self.total_size > 0 {
			#[cfg(unix)]
			unsafe {
				munmap(self.base as *mut c_void, self.total_size);
			}
			#[cfg(windows)]
			unsafe {
				VirtualFree(self.base as *mut c_void, 0, MEM_RELEASE);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Architecture/ABI context switch
// ---------------------------------------------------------------------------

#[cfg(all(target_arch = "x86_64", unix))]
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct SavedRegs {
	rsp: u64,   // offset 0
	rbx: u64,   // offset 8
	rbp: u64,   // offset 16
	r12: u64,   // offset 24
	r13: u64,   // offset 32
	r14: u64,   // offset 40
	r15: u64,   // offset 48
	mxcsr: u32, // offset 56
	fcw: u16,   // offset 60
	_pad: u16,  // offset 62
}

#[cfg(all(target_arch = "x86_64", unix, not(target_os = "macos")))]
core::arch::global_asm!(
	".global js2wasm_coro_switch",
	".type js2wasm_coro_switch, @function",
	"js2wasm_coro_switch:",
	"    mov [rdi + 0],  rsp",
	"    mov [rdi + 8],  rbx",
	"    mov [rdi + 16], rbp",
	"    mov [rdi + 24], r12",
	"    mov [rdi + 32], r13",
	"    mov [rdi + 40], r14",
	"    mov [rdi + 48], r15",
	"    stmxcsr [rdi + 56]",
	"    fnstcw  [rdi + 60]",
	"    ldmxcsr [rsi + 56]",
	"    fldcw   [rsi + 60]",
	"    mov rbx, [rsi + 8]",
	"    mov rbp, [rsi + 16]",
	"    mov r12, [rsi + 24]",
	"    mov r13, [rsi + 32]",
	"    mov r14, [rsi + 40]",
	"    mov r15, [rsi + 48]",
	"    mov rsp, [rsi + 0]",
	"    ret",
	".size js2wasm_coro_switch, .-js2wasm_coro_switch",
	".global js2wasm_coro_trampoline",
	".type js2wasm_coro_trampoline, @function",
	"js2wasm_coro_trampoline:",
	"    mov rdi, r12",
	"    jmp js2wasm_coro_entry",
	".size js2wasm_coro_trampoline, .-js2wasm_coro_trampoline",
);

#[cfg(all(target_arch = "x86_64", target_os = "macos"))]
core::arch::global_asm!(
	".global _js2wasm_coro_switch",
	"_js2wasm_coro_switch:",
	"    mov [rdi + 0],  rsp",
	"    mov [rdi + 8],  rbx",
	"    mov [rdi + 16], rbp",
	"    mov [rdi + 24], r12",
	"    mov [rdi + 32], r13",
	"    mov [rdi + 40], r14",
	"    mov [rdi + 48], r15",
	"    stmxcsr [rdi + 56]",
	"    fnstcw  [rdi + 60]",
	"    ldmxcsr [rsi + 56]",
	"    fldcw   [rsi + 60]",
	"    mov rbx, [rsi + 8]",
	"    mov rbp, [rsi + 16]",
	"    mov r12, [rsi + 24]",
	"    mov r13, [rsi + 32]",
	"    mov r14, [rsi + 40]",
	"    mov r15, [rsi + 48]",
	"    mov rsp, [rsi + 0]",
	"    ret",
	".global _js2wasm_coro_trampoline",
	"_js2wasm_coro_trampoline:",
	"    mov rdi, r12",
	"    jmp _js2wasm_coro_entry",
);

#[cfg(all(target_arch = "x86_64", windows))]
#[repr(C, align(16))]
#[derive(Default, Clone, Copy)]
struct SavedRegs {
	rsp: u64,             // offset 0
	rbx: u64,             // offset 8
	rbp: u64,             // offset 16
	rdi: u64,             // offset 24
	rsi: u64,             // offset 32
	r12: u64,             // offset 40
	r13: u64,             // offset 48
	r14: u64,             // offset 56
	r15: u64,             // offset 64
	stack_base: u64,      // offset 72 (TEB gs:[0x08])
	stack_limit: u64,     // offset 80 (TEB gs:[0x10])
	dealloc_stack: u64,   // offset 88 (TEB gs:[0x1478])
	mxcsr: u32,           // offset 96
	fcw: u16,             // offset 100
	_pad: [u16; 5],       // offset 102..112
	xmm: [[u64; 2]; 10],  // offset 112..272 (xmm6..xmm15)
}

#[cfg(all(target_arch = "x86_64", windows))]
core::arch::global_asm!(
	".global js2wasm_coro_switch",
	"js2wasm_coro_switch:",
	"    mov [rcx + 0],  rsp",
	"    mov [rcx + 8],  rbx",
	"    mov [rcx + 16], rbp",
	"    mov [rcx + 24], rdi",
	"    mov [rcx + 32], rsi",
	"    mov [rcx + 40], r12",
	"    mov [rcx + 48], r13",
	"    mov [rcx + 56], r14",
	"    mov [rcx + 64], r15",
	"    mov rax, gs:[0x08]",
	"    mov [rcx + 72], rax",
	"    mov rax, gs:[0x10]",
	"    mov [rcx + 80], rax",
	"    mov rax, gs:[0x1478]",
	"    mov [rcx + 88], rax",
	"    stmxcsr [rcx + 96]",
	"    fnstcw  [rcx + 100]",
	"    movups [rcx + 112], xmm6",
	"    movups [rcx + 128], xmm7",
	"    movups [rcx + 144], xmm8",
	"    movups [rcx + 160], xmm9",
	"    movups [rcx + 176], xmm10",
	"    movups [rcx + 192], xmm11",
	"    movups [rcx + 208], xmm12",
	"    movups [rcx + 224], xmm13",
	"    movups [rcx + 240], xmm14",
	"    movups [rcx + 256], xmm15",
	"    movups xmm6,  [rdx + 112]",
	"    movups xmm7,  [rdx + 128]",
	"    movups xmm8,  [rdx + 144]",
	"    movups xmm9,  [rdx + 160]",
	"    movups xmm10, [rdx + 176]",
	"    movups xmm11, [rdx + 192]",
	"    movups xmm12, [rdx + 208]",
	"    movups xmm13, [rdx + 224]",
	"    movups xmm14, [rdx + 240]",
	"    movups xmm15, [rdx + 256]",
	"    ldmxcsr [rdx + 96]",
	"    fldcw   [rdx + 100]",
	"    mov rax, [rdx + 72]",
	"    mov gs:[0x08], rax",
	"    mov rax, [rdx + 80]",
	"    mov gs:[0x10], rax",
	"    mov rax, [rdx + 88]",
	"    mov gs:[0x1478], rax",
	"    mov rbx, [rdx + 8]",
	"    mov rbp, [rdx + 16]",
	"    mov rdi, [rdx + 24]",
	"    mov rsi, [rdx + 32]",
	"    mov r12, [rdx + 40]",
	"    mov r13, [rdx + 48]",
	"    mov r14, [rdx + 56]",
	"    mov r15, [rdx + 64]",
	"    mov rsp, [rdx + 0]",
	"    ret",
	".global js2wasm_coro_trampoline",
	"js2wasm_coro_trampoline:",
	"    mov rcx, r12",
	"    jmp js2wasm_coro_entry",
);

#[cfg(all(target_arch = "aarch64", unix))]
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct SavedRegs {
	sp: u64,            // offset 0
	x19_x28: [u64; 10], // offsets 8..88
	x29: u64,           // offset 88 (fp)
	x30: u64,           // offset 96 (lr)
	d8_d15: [u64; 8],   // offsets 104..168
}

#[cfg(all(target_arch = "aarch64", unix, not(target_os = "macos")))]
core::arch::global_asm!(
	".global js2wasm_coro_switch",
	".type js2wasm_coro_switch, %function",
	"js2wasm_coro_switch:",
	"    mov x2, sp",
	"    str x2, [x0, #0]",
	"    stp x19, x20, [x0, #8]",
	"    stp x21, x22, [x0, #24]",
	"    stp x23, x24, [x0, #40]",
	"    stp x25, x26, [x0, #56]",
	"    stp x27, x28, [x0, #72]",
	"    stp x29, x30, [x0, #88]",
	"    stp d8,  d9,  [x0, #104]",
	"    stp d10, d11, [x0, #120]",
	"    stp d12, d13, [x0, #136]",
	"    stp d14, d15, [x0, #152]",
	"    ldp x19, x20, [x1, #8]",
	"    ldp x21, x22, [x1, #24]",
	"    ldp x23, x24, [x1, #40]",
	"    ldp x25, x26, [x1, #56]",
	"    ldp x27, x28, [x1, #72]",
	"    ldp x29, x30, [x1, #88]",
	"    ldp d8,  d9,  [x1, #104]",
	"    ldp d10, d11, [x1, #120]",
	"    ldp d12, d13, [x1, #136]",
	"    ldp d14, d15, [x1, #152]",
	"    ldr x2, [x1, #0]",
	"    mov sp, x2",
	"    ret",
	".size js2wasm_coro_switch, .-js2wasm_coro_switch",
	".global js2wasm_coro_trampoline",
	".type js2wasm_coro_trampoline, %function",
	"js2wasm_coro_trampoline:",
	"    mov x0, x19",
	"    b js2wasm_coro_entry",
	".size js2wasm_coro_trampoline, .-js2wasm_coro_trampoline",
);

#[cfg(all(target_arch = "aarch64", target_os = "macos"))]
core::arch::global_asm!(
	".global _js2wasm_coro_switch",
	".p2align 2",
	"_js2wasm_coro_switch:",
	"    mov x2, sp",
	"    str x2, [x0, #0]",
	"    stp x19, x20, [x0, #8]",
	"    stp x21, x22, [x0, #24]",
	"    stp x23, x24, [x0, #40]",
	"    stp x25, x26, [x0, #56]",
	"    stp x27, x28, [x0, #72]",
	"    stp x29, x30, [x0, #88]",
	"    stp d8,  d9,  [x0, #104]",
	"    stp d10, d11, [x0, #120]",
	"    stp d12, d13, [x0, #136]",
	"    stp d14, d15, [x0, #152]",
	"    ldp x19, x20, [x1, #8]",
	"    ldp x21, x22, [x1, #24]",
	"    ldp x23, x24, [x1, #40]",
	"    ldp x25, x26, [x1, #56]",
	"    ldp x27, x28, [x1, #72]",
	"    ldp x29, x30, [x1, #88]",
	"    ldp d8,  d9,  [x1, #104]",
	"    ldp d10, d11, [x1, #120]",
	"    ldp d12, d13, [x1, #136]",
	"    ldp d14, d15, [x1, #152]",
	"    ldr x2, [x1, #0]",
	"    mov sp, x2",
	"    ret",
	".global _js2wasm_coro_trampoline",
	".p2align 2",
	"_js2wasm_coro_trampoline:",
	"    mov x0, x19",
	"    b _js2wasm_coro_entry",
);

unsafe extern "C" {
	fn js2wasm_coro_switch(from: *mut SavedRegs, to: *const SavedRegs);
	fn js2wasm_coro_trampoline();
}

#[cfg(all(target_arch = "x86_64", unix))]
fn init_coro_regs(stack: &CoroStack, inner_ptr: *mut CoroInner) -> SavedRegs {
	// `usable_top` is 16-byte aligned; placing `js2wasm_coro_trampoline` at
	// `usable_top - 16` means after `ret` pops it, `rsp % 16 == 8`.
	let init_rsp = unsafe { stack.usable_top.sub(16) as *mut u64 };
	unsafe {
		*init_rsp = js2wasm_coro_trampoline as *const () as u64;
	}
	SavedRegs {
		rsp: init_rsp as u64,
		r12: inner_ptr as u64,
		mxcsr: 0x1f80, // default SSE MXCSR (all exceptions masked)
		fcw: 0x037f,   // default x87 FPU control word
		..SavedRegs::default()
	}
}

#[cfg(all(target_arch = "x86_64", windows))]
fn init_coro_regs(stack: &CoroStack, inner_ptr: *mut CoroInner) -> SavedRegs {
	// Win64 requires 32 bytes of caller shadow space above the return address
	// and `rsp % 16 == 8` on entry to `js2wasm_coro_entry`.
	let init_rsp = unsafe { stack.usable_top.sub(48) as *mut u64 };
	unsafe {
		*init_rsp = js2wasm_coro_trampoline as *const () as u64;
	}
	SavedRegs {
		rsp: init_rsp as u64,
		r12: inner_ptr as u64,
		stack_base: stack.usable_top as u64,
		stack_limit: (stack.base as usize + PAGE_SIZE) as u64,
		dealloc_stack: stack.base as u64,
		mxcsr: 0x1f80,
		fcw: 0x037f,
		..SavedRegs::default()
	}
}

#[cfg(all(target_arch = "aarch64", unix))]
fn init_coro_regs(stack: &CoroStack, inner_ptr: *mut CoroInner) -> SavedRegs {
	let mut regs = SavedRegs::default();
	regs.sp = stack.usable_top as u64;
	regs.x19_x28[0] = inner_ptr as u64;
	regs.x30 = js2wasm_coro_trampoline as *const () as u64;
	regs
}

// ---------------------------------------------------------------------------
// Per-coroutine runtime context
// ---------------------------------------------------------------------------

type CoroEntryFn = Box<dyn FnOnce() -> Result<String, String> + Send + 'static>;

/// Thread-safe handle allowing another thread to request termination of an
/// in-flight coroutine even while it is executing a tight JIT loop.
#[derive(Clone)]
pub struct TrapHandle {
	pub flag: Arc<AtomicI32>,
	vmctx_ptr: Arc<AtomicU64>,
}

impl TrapHandle {
	fn new() -> Self {
		Self {
			flag: Arc::new(AtomicI32::new(0)),
			vmctx_ptr: Arc::new(AtomicU64::new(0)),
		}
	}

	pub fn set_terminated(&self) {
		self.flag.store(TRAP_TERMINATED, Ordering::Release);
		let raw = self.vmctx_ptr.load(Ordering::Acquire);
		if raw != 0 {
			let ctx = unsafe { &*(raw as *const VmContext) };
			ctx.trapped.store(TRAP_TERMINATED, Ordering::Release);
		}
	}

	pub fn is_terminated(&self) -> bool {
		self.flag.load(Ordering::Acquire) != 0
	}

	fn attach_vmctx(&self, ptr: *mut VmContext) {
		self.vmctx_ptr.store(ptr as u64, Ordering::Release);
		if self.flag.load(Ordering::Acquire) != 0 && !ptr.is_null() {
			unsafe { (*ptr).trapped.store(TRAP_TERMINATED, Ordering::Release) };
		}
	}

	fn detach_vmctx(&self) {
		self.vmctx_ptr.store(0, Ordering::Release);
	}
}

/// Per-coroutine linear-memory execution header ranges saved/restored across
/// `js2wasm_coro_switch`: `HDR_STACK_DEPTH` (16..20), `HDR_THIS_VAL` (24..32),
/// `HDR_EXC_*` (96..120), and `SHADOW_STACK` (128..512). Shared heap/allocator,
/// global object, constructor cache, and Promise queues are NOT saved so all
/// coroutines observe the same realm state.
const SAVED_EXEC_SLOT_BYTES: usize = 4 + 8 + 24 + 384 + 4;
const SAVED_CALL_DEPTH_OFF: usize = 4 + 8 + 24 + 384;
const SAVED_EXEC_RANGES: [(usize, usize, usize); 4] = [
	(16, 4, 0),    // HDR_STACK_DEPTH
	(24, 8, 4),    // HDR_THIS_VAL
	(96, 24, 12),  // HDR_EXC_ACTIVE, HDR_EXC_VAL, HDR_EXC_LOC, HDR_EXC_DEPTH
	(128, 384, 36), // SHADOW_STACK_BASE (48 * 8)
];

unsafe fn snapshot_exec_slots(vmctx: *const VmContext, out: &mut [u8; SAVED_EXEC_SLOT_BYTES]) {
	if vmctx.is_null() {
		return;
	}
	let ctx = unsafe { &*vmctx };
	out[SAVED_CALL_DEPTH_OFF..SAVED_CALL_DEPTH_OFF + 4]
		.copy_from_slice(&ctx.call_depth.to_le_bytes());
	if ctx.mem_ptr.is_null() || ctx.mem_len < 512 {
		return;
	}
	for (mem_off, len, dst_off) in SAVED_EXEC_RANGES {
		unsafe {
			std::ptr::copy_nonoverlapping(
				ctx.mem_ptr.add(mem_off),
				out.as_mut_ptr().add(dst_off),
				len,
			);
		}
	}
}

unsafe fn restore_exec_slots(vmctx: *mut VmContext, src: &[u8; SAVED_EXEC_SLOT_BYTES]) {
	if vmctx.is_null() {
		return;
	}
	let ctx = unsafe { &mut *vmctx };
	let mut depth_bytes = [0u8; 4];
	depth_bytes.copy_from_slice(&src[SAVED_CALL_DEPTH_OFF..SAVED_CALL_DEPTH_OFF + 4]);
	ctx.call_depth = u32::from_le_bytes(depth_bytes);
	if ctx.mem_ptr.is_null() || ctx.mem_len < 512 {
		return;
	}
	for (mem_off, len, src_off) in SAVED_EXEC_RANGES {
		unsafe {
			std::ptr::copy_nonoverlapping(
				src.as_ptr().add(src_off),
				ctx.mem_ptr.add(mem_off),
				len,
			);
		}
	}
}

unsafe fn reset_exec_slots(vmctx: *mut VmContext) {
	if vmctx.is_null() {
		return;
	}
	let ctx = unsafe { &*vmctx };
	if ctx.mem_ptr.is_null() || ctx.mem_len < 512 {
		return;
	}
	for (mem_off, len, _) in SAVED_EXEC_RANGES {
		unsafe {
			std::ptr::write_bytes(ctx.mem_ptr.add(mem_off), 0, len);
		}
	}
	unsafe {
		std::ptr::copy_nonoverlapping(
			&VAL_UNDEF.to_le_bytes()[0],
			ctx.mem_ptr.add(24),
			8,
		);
	}
}

struct CoroInner {
	id: CoroId,
	status: CoroStatus,
	coro_regs: SavedRegs,
	sched_regs: SavedRegs,
	entry: Option<CoroEntryFn>,
	suspend_reason: Option<SuspendReason>,
	result: Option<Result<String, String>>,
	resume_payload: Option<Result<String, String>>,
	killed: bool,
	awaiting_promise: bool,
	auto_reap: bool,
	has_saved_slots: bool,
	saved_slots: [u8; SAVED_EXEC_SLOT_BYTES],
	logs: Vec<String>,
	trap: TrapHandle,
	scheduler_ptr: *mut CoroScheduler,
	stack_top: usize,
}

thread_local! {
	static ACTIVE_CORO: Cell<*mut CoroInner> = const { Cell::new(std::ptr::null_mut()) };
}

#[unsafe(no_mangle)]
extern "C" fn js2wasm_coro_entry(ctx_ptr: *mut CoroInner) -> ! {
	let inner = unsafe { &mut *ctx_ptr };
	let entry = inner.entry.take();
	let outcome = match entry {
		Some(f) => match catch_unwind(AssertUnwindSafe(f)) {
			Ok(res) => res,
			Err(panic_payload) => {
				let msg = if let Some(s) = panic_payload.downcast_ref::<&str>() {
					(*s).to_owned()
				} else if let Some(s) = panic_payload.downcast_ref::<String>() {
					s.clone()
				} else {
					"coroutine panicked".to_owned()
				};
				Err(msg)
			}
		},
		None => Err("coroutine entry already consumed".to_owned()),
	};

	let inner = unsafe { &mut *ctx_ptr };
	inner.result = Some(outcome);
	inner.suspend_reason = None;
	inner.status = if inner.killed {
		CoroStatus::Killed
	} else if matches!(inner.result, Some(Ok(_))) {
		CoroStatus::Done
	} else {
		CoroStatus::Error
	};

	// Switch back to the scheduler. Never returns.
	let from = &mut inner.coro_regs as *mut SavedRegs;
	let to = &inner.sched_regs as *const SavedRegs;
	unsafe { js2wasm_coro_switch(from, to) };
	unreachable!("returned to finished coroutine")
}

/// Return the `CoroId` of the currently executing coroutine, or `None` when
/// called outside a coroutine.
pub fn coro_current() -> Option<CoroId> {
	ACTIVE_CORO.with(|c| {
		let p = c.get();
		if p.is_null() {
			None
		} else {
			Some(unsafe { (*p).id })
		}
	})
}

/// Top (highest address) of the active coroutine's stack, if executing inside one.
pub(crate) fn active_coro_stack_top() -> Option<usize> {
	ACTIVE_CORO.with(|c| {
		let p = c.get();
		if p.is_null() {
			None
		} else {
			let top = unsafe { (*p).stack_top };
			if top == 0 { None } else { Some(top) }
		}
	})
}

/// Append a log line to the currently executing coroutine's log buffer, if any.
pub fn record_active_coro_log(line: &str) {
	ACTIVE_CORO.with(|c| {
		let p = c.get();
		if !p.is_null() {
			unsafe { (*p).logs.push(line.to_owned()) };
		}
	});
}

/// Suspend the currently executing coroutine with `reason` and return control
/// to the scheduler.
///
/// Returns `Ok(payload_json)` when resumed with a host reply or `Ok("")` for a
/// plain yield/timer wake, or `Err("killed")` if killed while suspended.
pub fn coro_yield(reason: SuspendReason) -> Result<String, String> {
	let ptr = ACTIVE_CORO.with(|c| c.get());
	assert!(!ptr.is_null(), "coro_yield called outside a coroutine");
	let inner = unsafe { &mut *ptr };
	if inner.killed || inner.trap.is_terminated() {
		return Err("coroutine killed".to_owned());
	}
	// Remember the currently attached vmctx (if running inside a shared session)
	// and detach while parked so killing another coroutine does not trap us.
	let saved_vmctx = inner.trap.vmctx_ptr.load(Ordering::Acquire) as *mut VmContext;
	if !saved_vmctx.is_null() {
		unsafe { snapshot_exec_slots(saved_vmctx, &mut inner.saved_slots) };
		inner.has_saved_slots = true;
	}
	inner.trap.detach_vmctx();

	inner.suspend_reason = Some(reason);
	inner.status = CoroStatus::Suspended;

	let from = &mut inner.coro_regs as *mut SavedRegs;
	let to = &inner.sched_regs as *const SavedRegs;
	unsafe { js2wasm_coro_switch(from, to) };

	// Resumed right here on the exact same native stack frame.
	let inner = unsafe { &mut *ptr };
	if !saved_vmctx.is_null() {
		if !inner.killed && !inner.trap.is_terminated() {
			unsafe { (*saved_vmctx).trapped.store(0, Ordering::Release) };
		}
		inner.trap.attach_vmctx(saved_vmctx);
	}
	if inner.killed || inner.trap.is_terminated() {
		return Err("coroutine killed".to_owned());
	}
	inner
		.resume_payload
		.take()
		.unwrap_or_else(|| Ok(String::new()))
}

/// Sleep the current coroutine for `ms` milliseconds using the scheduler's
/// timer wheel. Does not block the worker thread.
pub fn coro_sleep_ms(ms: u64) -> Result<(), String> {
	let wake_at = Instant::now() + Duration::from_millis(ms);
	coro_yield(SuspendReason::Sleep { wake_at }).map(|_| ())
}

/// Suspend the current coroutine awaiting an external host/browser round-trip
/// (permission prompt, notification permission, modal alert/dialog,
/// `beforeunload`, file picker, async fetch). Returns the reply JSON string
/// supplied to `answer_host_call`.
pub fn coro_await_host(kind: &str, arg_json: &str) -> Result<String, String> {
	let ptr = ACTIVE_CORO.with(|c| c.get());
	assert!(!ptr.is_null(), "coro_await_host called outside a coroutine");
	let call_id = {
		let inner = unsafe { &mut *ptr };
		let sched = unsafe { &mut *inner.scheduler_ptr };
		sched.alloc_call_id()
	};
	coro_yield(SuspendReason::HostCall {
		call_id,
		kind: kind.to_owned(),
		arg_json: arg_json.to_owned(),
	})
}

/// Spawn a new JS coroutine into the currently active scheduler from inside a
/// running coroutine.
pub fn coro_spawn(src: &str, script_url: &str) -> Result<CoroId, String> {
	let ptr = ACTIVE_CORO.with(|c| c.get());
	if ptr.is_null() {
		return Err("coro_spawn called outside a coroutine".to_owned());
	}
	let sched = unsafe { &mut *(*ptr).scheduler_ptr };
	Ok(sched.coro_create_js(src, script_url))
}

/// Optional dispatch hook called from `runtime::host_global_call` so guest JS
/// compiled by `js2wasm` can invoke `__rw_coro_*` host functions and suspend
/// directly inside its Cranelift JIT frame.
pub unsafe fn maybe_handle_coro_call(
	vmctx: *mut VmContext,
	name: &str,
	arg0: i64,
	arg1: i64,
) -> Option<i64> {
	if !name.starts_with("__rw_coro_") {
		return None;
	}
	match name {
		"__rw_coro_current" => {
			let id = coro_current().unwrap_or(0) as f64;
			Some(f64::to_bits(id) as i64)
		}
		"__rw_coro_yield" => {
			if coro_current().is_none() {
				return Some(VAL_UNDEF);
			}
			if coro_yield(SuspendReason::Yield).is_err() && !vmctx.is_null() {
				unsafe { (*vmctx).trapped.store(TRAP_TERMINATED, Ordering::Release) };
			}
			Some(VAL_UNDEF)
		}
		"__rw_coro_sleep_ms" => {
			if coro_current().is_none() {
				return Some(VAL_UNDEF);
			}
			let ms_f = f64::from_bits(arg0 as u64);
			let ms = if ms_f.is_finite() && ms_f > 0.0 {
				ms_f as u64
			} else {
				0
			};
			if coro_sleep_ms(ms).is_err() && !vmctx.is_null() {
				unsafe { (*vmctx).trapped.store(TRAP_TERMINATED, Ordering::Release) };
			}
			Some(VAL_UNDEF)
		}
		"__rw_coro_await_promise" => {
			if coro_current().is_none() {
				return Some(VAL_UNDEF);
			}
			let ptr = ACTIVE_CORO.with(|c| c.get());
			if !ptr.is_null() {
				unsafe { (*ptr).awaiting_promise = true };
			}
			// Suspend with a short Sleep (not Yield) so step_coros() returns to the
			// worker event loop to process FETCH_DONE/timers while wake_promise_waiters()
			// resumes immediately when a Promise reaction drains.
			let wake_at = Instant::now() + Duration::from_millis(2);
			let res = coro_yield(SuspendReason::Sleep { wake_at });
			if !ptr.is_null() {
				unsafe { (*ptr).awaiting_promise = false };
			}
			if res.is_err() {
				if !vmctx.is_null() {
					unsafe { (*vmctx).trapped.store(TRAP_TERMINATED, Ordering::Release) };
				}
				return Some(crate::runtime::VAL_FALSE);
			}
			Some(crate::runtime::VAL_TRUE)
		}
		"__rw_coro_await_host" => {
			if coro_current().is_none() {
				return Some(VAL_UNDEF);
			}
			let kind = unsafe { format_js_val(vmctx, arg0) };
			let arg_json = unsafe { encode_val_json(vmctx, arg1) };
			match coro_await_host(&kind, &arg_json) {
				Ok(payload) => Some(unsafe { decode_json_to_val(vmctx, &payload) }),
				Err(_) => {
					if !vmctx.is_null() {
						unsafe { (*vmctx).trapped.store(TRAP_TERMINATED, Ordering::Release) };
					}
					Some(VAL_UNDEF)
				}
			}
		}
		"__rw_coro_spawn" => {
			if coro_current().is_none() {
				return Some(f64::to_bits(0.0) as i64);
			}
			let src = unsafe { format_js_val(vmctx, arg0) };
			let url = if arg1 != VAL_UNDEF {
				unsafe { format_js_val(vmctx, arg1) }
			} else {
				"coro.js".to_owned()
			};
			let id = coro_spawn(&src, &url).unwrap_or(0) as f64;
			Some(f64::to_bits(id) as i64)
		}
		_ => None,
	}
}

/// N-argument JSON dispatch hook for `__rw_coro_*` calls arriving via `host_global_call_n`.
pub unsafe fn maybe_handle_coro_call_n(
	vmctx: *mut VmContext,
	name: &str,
	args: &[String],
) -> Option<i64> {
	if !name.starts_with("__rw_coro_") {
		return None;
	}
	let arg0 = args
		.first()
		.map_or(VAL_UNDEF, |s| unsafe { decode_json_to_val(vmctx, s) });
	let arg1 = args
		.get(1)
		.map_or(VAL_UNDEF, |s| unsafe { decode_json_to_val(vmctx, s) });
	unsafe { maybe_handle_coro_call(vmctx, name, arg0, arg1) }
}

/// Compile and run a JS script inside the current coroutine.
///
/// When the scheduler is attached to a `Js2wasmSession`, compiles and links
/// into that session so `Js2wasmHostBindings`, `VmContext`, linear memory,
/// globals, and the funcref table are all shared across coroutines and `eval`.
/// Otherwise falls back to a standalone per-coroutine `HostState`/`VmContext`.
fn run_js_on_coro(src: &str, url: &str) -> Result<String, String> {
	let coro_ptr = ACTIVE_CORO.with(|c| c.get());
	let attached_sess = if !coro_ptr.is_null() {
		unsafe {
			let sched_ptr = (*coro_ptr).scheduler_ptr;
			if !sched_ptr.is_null() {
				(*sched_ptr).attached_session
			} else {
				std::ptr::null_mut()
			}
		}
	} else {
		std::ptr::null_mut()
	};

	if !attached_sess.is_null() {
		return unsafe { run_js_on_session_coro(attached_sess, coro_ptr, src, url) };
	}

	let compiled_wasm = compile_js_to_wasm(src, url)?;
	let module = parse_module(&compiled_wasm.wasm_binary)?;
	let compiled = compile_into_jit(&module)?;

	let initial_pages = module.mem_min.max(1);
	let max_pages = module.mem_max.unwrap_or(4096).max(initial_pages);
	let mut host = Box::new(HostState::new(initial_pages));

	for seg in &module.data_segments {
		let start = seg.offset as usize;
		let end = start
			.checked_add(seg.bytes.len())
			.ok_or_else(|| "data segment offset overflow".to_owned())?;
		if end > host.mem_backing.len() {
			let mem_len = host.mem_backing.len();
			let mut msg = String::with_capacity(96);
			let push_usize = |out: &mut String, mut n: usize| {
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
				out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..20]) });
			};
			msg.push_str("data segment [");
			push_usize(&mut msg, start);
			msg.push_str("..");
			push_usize(&mut msg, end);
			msg.push_str("] exceeds initial memory ");
			push_usize(&mut msg, mem_len);
			return Err(msg);
		}
		host.mem_backing[start..end].copy_from_slice(&seg.bytes);
	}

	let table_size = module.table_min as usize;
	host.table_backing = vec![std::ptr::null(); table_size];
	for elem in &module.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if slot >= host.table_backing.len() {
				host.table_backing.resize(slot + 1, std::ptr::null());
			}
			if let Some(ptr) = compiled.func_ptr(fidx as usize, module.imports.len()) {
				host.table_backing[slot] = ptr;
			} else if let Some(ref lazy_mod) = compiled.lazy_module {
				let local_idx = (fidx as usize) - module.imports.len();
				host.lazy_slots
					.insert(slot as u32, (lazy_mod.clone(), local_idx));
			}
		}
	}

	let mem_ptr = host.mem_backing.as_mut_ptr();
	let mem_len = host.mem_backing.len();
	let table_ptr = host.table_backing.as_ptr();
	let table_len = host.table_backing.len() as u32;
	let host_ptr: *mut HostState = &mut *host;

	let mut vmctx = VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: initial_pages,
		mem_max_pages: max_pages,
		table_len,
		call_depth: 0,
		mem_ptr,
		mem_len,
		table_ptr,
		host: host_ptr,
	};

	let coro_ptr = ACTIVE_CORO.with(|c| c.get());
	let trap = if !coro_ptr.is_null() {
		let t = unsafe { (*coro_ptr).trap.clone() };
		t.attach_vmctx(&mut vmctx);
		Some(t)
	} else {
		None
	};

	let main_fn: unsafe extern "C" fn(*mut VmContext) =
		unsafe { std::mem::transmute(compiled.main_ptr) };
	unsafe { main_fn(&mut vmctx) };

	if let Some(t) = &trap {
		t.detach_vmctx();
	}

	let exit_code = vmctx.trapped.load(Ordering::Acquire);
	let logs = std::mem::take(&mut host.logs);
	let err = host.error.take();

	if !coro_ptr.is_null() {
		// Logs pushed through `host_log` / `host_global_call("__rw_log")` are
		// already recorded on `inner.logs` live; only append if none were captured.
		let existing_len = unsafe { (*coro_ptr).logs.len() };
		if existing_len == 0 && !logs.is_empty() {
			unsafe { (*coro_ptr).logs.extend(logs.iter().cloned()) };
		}
	}

	unsafe { compiled.free_memory() };

	if exit_code == TRAP_TERMINATED {
		return Err("terminated".to_owned());
	}
	if let Some(e) = err {
		let mut msg = String::with_capacity(e.name.len() + 2 + e.message.len());
		msg.push_str(&e.name);
		msg.push_str(": ");
		msg.push_str(&e.message);
		return Err(msg);
	}
	if exit_code != 0 {
		let mut msg = String::with_capacity(31);
		msg.push_str("wasm trap exit_code=");
		let mut buf = [0u8; 11];
		let mut i = buf.len();
		let mut u = exit_code.unsigned_abs();
		if u == 0 {
			i -= 1;
			buf[i] = b'0';
		} else {
			while u > 0 {
				i -= 1;
				buf[i] = b'0' + (u % 10) as u8;
				u /= 10;
			}
			if exit_code < 0 {
				i -= 1;
				buf[i] = b'-';
			}
		}
		msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
		return Err(msg);
	}
	Ok(json_encode_logs(&logs))
}

unsafe fn run_js_on_session_coro(
	sess: *mut Js2wasmSession,
	coro_ptr: *mut CoroInner,
	src: &str,
	url: &str,
) -> Result<String, String> {
	if unsafe { (*sess).is_oom_poisoned() } {
		return Ok(String::new());
	}
	let main_ptr = unsafe { (*sess).compile_and_link(src, url)? };
	let vmctx_ptr = unsafe { (*sess).vmctx_mut_ptr() };
	unsafe {
		(*sess).clear_run_state();
	}

	let trap = if !coro_ptr.is_null() {
		let t = unsafe { (*coro_ptr).trap.clone() };
		t.attach_vmctx(vmctx_ptr);
		Some(t)
	} else {
		None
	};

	let main_fn: unsafe extern "C" fn(*mut VmContext) = unsafe { std::mem::transmute(main_ptr) };
	unsafe { main_fn(vmctx_ptr) };

	if let Some(t) = &trap {
		t.detach_vmctx();
	}

	let exit_code = unsafe { (*vmctx_ptr).trapped.load(Ordering::Acquire) };
	let err = unsafe { (*sess).take_error() };
	let logs = if !coro_ptr.is_null() {
		unsafe { (*coro_ptr).logs.clone() }
	} else {
		Vec::new()
	};

	if exit_code == TRAP_TERMINATED {
		return Err("terminated".to_owned());
	}
	if let Some(e) = err {
		let mut msg = String::with_capacity(e.name.len() + 2 + e.message.len());
		msg.push_str(&e.name);
		msg.push_str(": ");
		msg.push_str(&e.message);
		return Err(msg);
	}
	if exit_code != 0 {
		let mut msg = String::with_capacity(31);
		msg.push_str("wasm trap exit_code=");
		let mut buf = [0u8; 11];
		let mut i = buf.len();
		let mut u = exit_code.unsigned_abs();
		if u == 0 {
			i -= 1;
			buf[i] = b'0';
		} else {
			while u > 0 {
				i -= 1;
				buf[i] = b'0' + (u % 10) as u8;
				u /= 10;
			}
			if exit_code < 0 {
				i -= 1;
				buf[i] = b'-';
			}
		}
		msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
		return Err(msg);
	}
	Ok(json_encode_logs(&logs))
}

fn json_encode_logs(logs: &[String]) -> String {
	if logs.is_empty() {
		return "null".to_owned();
	}
	let cap: usize = 11 + logs.iter().map(|line| line.len() + 3).sum::<usize>();
	let mut out = String::with_capacity(cap);
	out.push_str("{\"logs\":[");
	for (i, line) in logs.iter().enumerate() {
		if i > 0 {
			out.push(',');
		}
		out.push('"');
		push_json_escaped(&mut out, line);
		out.push('"');
	}
	out.push_str("]}");
	out
}

// ---------------------------------------------------------------------------
// Coroutine & Scheduler
// ---------------------------------------------------------------------------

struct Coroutine {
	_stack: CoroStack,
	inner: Box<CoroInner>,
}

/// Thread-safe completion queue shared between the scheduler thread and any
/// C/host thread delivering replies via `answer_host_call`.
#[derive(Clone, Default)]
pub struct CompletionQueue {
	inner: Arc<Mutex<VecDeque<(CallId, String)>>>,
}

impl CompletionQueue {
	pub fn push(&self, call_id: CallId, payload_json: String) {
		if let Ok(mut q) = self.inner.lock() {
			q.push_back((call_id, payload_json));
		}
	}

	fn drain_all(&self) -> Vec<(CallId, String)> {
		if let Ok(mut q) = self.inner.lock() {
			if q.is_empty() {
				Vec::new()
			} else {
				Vec::from(std::mem::take(&mut *q))
			}
		} else {
			Vec::new()
		}
	}
}

/// Green-thread coroutine scheduler with:
/// - FIFO `ready` run queue
/// - Min-heap `timer_wheel` for sleeping coroutines
/// - `pending_io` map + thread-safe `completions` queue for host round-trips
pub struct CoroScheduler {
	next_coro_id: u64,
	next_call_id: u64,
	coroutines: HashMap<CoroId, Box<Coroutine>>,
	ready: VecDeque<CoroId>,
	timer_wheel: BinaryHeap<Reverse<(Instant, CoroId)>>,
	pending_io: HashMap<CallId, CoroId>,
	outbound_calls: VecDeque<PendingHostCall>,
	completions: CompletionQueue,
	attached_session: *mut Js2wasmSession,
}

impl Default for CoroScheduler {
	fn default() -> Self {
		Self::new()
	}
}

impl CoroScheduler {
	pub fn new() -> Self {
		Self {
			next_coro_id: 1,
			next_call_id: 1,
			coroutines: HashMap::new(),
			ready: VecDeque::new(),
			timer_wheel: BinaryHeap::new(),
			pending_io: HashMap::new(),
			outbound_calls: VecDeque::new(),
			completions: CompletionQueue::default(),
			attached_session: std::ptr::null_mut(),
		}
	}

	fn alloc_call_id(&mut self) -> CallId {
		let id = self.next_call_id;
		self.next_call_id = self.next_call_id.wrapping_add(1).max(1);
		id
	}

	/// Return a clone of the thread-safe completion queue so another thread
	/// (e.g., an async HTTP or browser IPC thread) can answer host calls while
	/// this scheduler runs other coroutines.
	pub fn completion_handle(&self) -> CompletionQueue {
		self.completions.clone()
	}

	/// Number of coroutines still live (Ready, Running or Suspended).
	/// Finished-but-unreaped ones (Done/Error/Killed) hold no native stack
	/// values, so they do not count.
	pub fn active_count(&self) -> usize {
		self.coroutines
			.values()
			.filter(|c| {
				matches!(
					c.inner.status,
					CoroStatus::Ready | CoroStatus::Running | CoroStatus::Suspended
				)
			})
			.count()
	}

	/// Create a coroutine from an arbitrary Rust closure with its own native
	/// stack and guard page. Enqueues it on the ready queue.
	pub fn coro_create<F>(&mut self, f: F) -> Result<CoroId, String>
	where
		F: FnOnce() -> Result<String, String> + Send + 'static,
	{
		let id = self.next_coro_id;
		self.next_coro_id = self.next_coro_id.wrapping_add(1).max(1);

		let stack = CoroStack::new(DEFAULT_STACK_SIZE)?;
		let sched_ptr: *mut CoroScheduler = self;

		let mut inner = Box::new(CoroInner {
			id,
			status: CoroStatus::Ready,
			coro_regs: SavedRegs::default(),
			sched_regs: SavedRegs::default(),
			entry: Some(Box::new(f)),
			suspend_reason: None,
			result: None,
			resume_payload: None,
			killed: false,
			awaiting_promise: false,
			auto_reap: false,
			has_saved_slots: false,
			saved_slots: [0u8; SAVED_EXEC_SLOT_BYTES],
			logs: Vec::new(),
			trap: TrapHandle::new(),
			scheduler_ptr: sched_ptr,
			stack_top: stack.usable_top as usize,
		});

		let inner_ptr: *mut CoroInner = &mut *inner;
		inner.coro_regs = init_coro_regs(&stack, inner_ptr);

		self.coroutines.insert(
			id,
			Box::new(Coroutine {
				_stack: stack,
				inner,
			}),
		);
		self.ready.push_back(id);
		Ok(id)
	}

	/// Create a coroutine that compiles and JIT-executes JavaScript source.
	pub fn coro_create_js(&mut self, src: &str, url: &str) -> CoroId {
		let src_owned = src.to_owned();
		let url_owned = url.to_owned();
		self.coro_create(move || run_js_on_coro(&src_owned, &url_owned))
			.expect("failed to allocate coroutine stack")
	}

	/// Create an auto-reaped coroutine that invokes a global JS function on the
	/// attached `Js2wasmSession`, allowing `await` to suspend without blocking the
	/// session event loop.
	pub fn coro_create_call_global(&mut self, name: &str, args_json: &str) -> CoroId {
		let name_owned = name.to_owned();
		let args_owned = args_json.to_owned();
		let id = self
			.coro_create(move || {
				let coro_ptr = ACTIVE_CORO.with(|c| c.get());
				let (sess, trap) = if !coro_ptr.is_null() {
					unsafe {
						let sched_ptr = (*coro_ptr).scheduler_ptr;
						let sess = if !sched_ptr.is_null() {
							(*sched_ptr).attached_session
						} else {
							std::ptr::null_mut()
						};
						(sess, Some((*coro_ptr).trap.clone()))
					}
				} else {
					(std::ptr::null_mut(), None)
				};
				if sess.is_null() {
					return Err("coro_create_call_global requires an attached session".to_owned());
				}
				let vmctx_ptr = unsafe { (*sess).vmctx_mut_ptr() };
				if let Some(t) = &trap {
					t.attach_vmctx(vmctx_ptr);
				}
				let res = unsafe { (*sess).call_global_no_drain(&name_owned, &args_owned) };
				if let Some(t) = &trap {
					t.detach_vmctx();
				}
				if let Err(ref msg) = res {
					unsafe {
						(*sess).record_coro_error(msg);
					}
				}
				res
			})
			.expect("failed to allocate coroutine stack");
		if let Some(coro) = self.coroutines.get_mut(&id) {
			coro.inner.auto_reap = true;
		}
		id
	}

	/// Move all coroutines currently suspended on `__rw_coro_await_promise` back to
	/// the ready queue so they re-check their Promise immediately after settlement.
	pub fn wake_promise_waiters(&mut self) -> usize {
		let mut woke = 0usize;
		let mut deferred = Vec::new();
		while let Some(entry) = self.timer_wheel.pop() {
			let Reverse((_, coro_id)) = entry;
			let should_wake = self
				.coroutines
				.get(&coro_id)
				.map(|c| {
					!c.inner.killed
						&& c.inner.status == CoroStatus::Suspended
						&& c.inner.awaiting_promise
				})
				.unwrap_or(false);
			if should_wake {
				if let Some(coro) = self.coroutines.get_mut(&coro_id) {
					coro.inner.resume_payload = Some(Ok(String::new()));
					coro.inner.status = CoroStatus::Ready;
					self.ready.push_back(coro_id);
					woke += 1;
				}
			} else {
				deferred.push(entry);
			}
		}
		for entry in deferred {
			self.timer_wheel.push(entry);
		}
		woke
	}

	/// Drain completed host round-trips and expired timers into the ready queue.
	pub fn pump_events(&mut self) {
		for (call_id, payload) in self.completions.drain_all() {
			if let Some(coro_id) = self.pending_io.remove(&call_id)
				&& let Some(coro) = self.coroutines.get_mut(&coro_id)
				&& !coro.inner.killed
				&& coro.inner.status == CoroStatus::Suspended
			{
				coro.inner.resume_payload = Some(Ok(payload));
				coro.inner.status = CoroStatus::Ready;
				self.ready.push_back(coro_id);
			}
		}

		let now = Instant::now();
		while let Some(&Reverse((wake_at, coro_id))) = self.timer_wheel.peek() {
			if wake_at > now {
				break;
			}
			self.timer_wheel.pop();
			if let Some(coro) = self.coroutines.get_mut(&coro_id)
				&& !coro.inner.killed
				&& coro.inner.status == CoroStatus::Suspended
			{
				coro.inner.resume_payload = Some(Ok(String::new()));
				coro.inner.status = CoroStatus::Ready;
				self.ready.push_back(coro_id);
			}
		}
	}

	/// Pop the next outbound host round-trip request emitted by a suspended coroutine.
	pub fn take_outbound_call(&mut self) -> Option<PendingHostCall> {
		self.outbound_calls.pop_front()
	}

	/// Drain all outbound host round-trip requests emitted so far.
	pub fn drain_outbound_calls(&mut self) -> Vec<PendingHostCall> {
		if self.outbound_calls.is_empty() {
			Vec::new()
		} else {
			Vec::from(std::mem::take(&mut self.outbound_calls))
		}
	}

	/// Re-queue outbound calls at the front (used when a C caller's buffer is too small).
	fn requeue_outbound_calls_front(&mut self, calls: Vec<PendingHostCall>) {
		for call in calls.into_iter().rev() {
			self.outbound_calls.push_front(call);
		}
	}

	/// Deliver a host/browser answer for `call_id`. Thread-safe.
	pub fn answer_host_call(&self, call_id: CallId, payload_json: &str) {
		self.completions.push(call_id, payload_json.to_owned());
	}

	/// Resume a single coroutine with an attached `Js2wasmSession` so it shares
	/// linear memory, `Js2wasmHostBindings`, `VmContext`, and `globals`.
	pub(crate) fn coro_resume_with_session(
		&mut self,
		id: CoroId,
		sess: *mut Js2wasmSession,
	) -> ResumeResult {
		let prev = self.attached_session;
		self.attached_session = sess;
		let res = self.coro_resume(id);
		self.attached_session = prev;
		res
	}

	/// Run one ready coroutine with an attached `Js2wasmSession`.
	pub(crate) fn step_with_session(&mut self, sess: *mut Js2wasmSession) -> bool {
		self.pump_events();
		let Some(id) = self.ready.pop_front() else {
			return false;
		};
		let _ = self.coro_resume_with_session(id, sess);
		true
	}

	/// Drain all currently ready coroutines with an attached `Js2wasmSession`.
	pub(crate) fn run_until_idle_with_session(&mut self, sess: *mut Js2wasmSession) -> usize {
		let mut steps = 0usize;
		while self.step_with_session(sess) {
			steps += 1;
		}
		steps
	}

	/// Resume a single coroutine until it yields, sleeps, awaits a host call,
	/// completes, or errors.
	pub fn coro_resume(&mut self, id: CoroId) -> ResumeResult {
		self.pump_events();

		let Some(coro) = self.coroutines.get_mut(&id) else {
			let mut msg = String::with_capacity(38);
			msg.push_str("unknown coroutine ");
			crate::push_u64_dec(&mut msg, id);
			return ResumeResult::Error(msg);
		};

		// Remove from ready queue if present.
		if let Some(pos) = self.ready.iter().position(|&cid| cid == id) {
			self.ready.remove(pos);
		}

		match coro.inner.status {
			CoroStatus::Done => {
				let val = coro
					.inner
					.result
					.clone()
					.unwrap_or_else(|| Ok("null".to_owned()))
					.unwrap_or_else(|_| "null".to_owned());
				return ResumeResult::Done(val);
			}
			CoroStatus::Killed => {
				return ResumeResult::Error("killed".to_owned());
			}
			CoroStatus::Error => {
				let msg = match &coro.inner.result {
					Some(Err(e)) => e.clone(),
					_ => "error".to_owned(),
				};
				return ResumeResult::Error(msg);
			}
			CoroStatus::Ready | CoroStatus::Suspended | CoroStatus::Running => {}
		}

		let inner_ptr: *mut CoroInner = &mut *coro.inner;
		let sched_ptr: *mut CoroScheduler = self;
		let attached_sess = self.attached_session;
		let mut sched_slots = [0u8; SAVED_EXEC_SLOT_BYTES];
		unsafe {
			(*inner_ptr).scheduler_ptr = sched_ptr;
			(*inner_ptr).status = CoroStatus::Running;
			if !attached_sess.is_null() {
				let vmctx_ptr = (*attached_sess).vmctx_mut_ptr();
				snapshot_exec_slots(vmctx_ptr, &mut sched_slots);
				if (*inner_ptr).has_saved_slots {
					restore_exec_slots(vmctx_ptr, &(*inner_ptr).saved_slots);
				} else {
					reset_exec_slots(vmctx_ptr);
				}
			}
		}

		let prev_active = ACTIVE_CORO.with(|c| {
			let old = c.get();
			c.set(inner_ptr);
			old
		});

		unsafe {
			let from = &mut (*inner_ptr).sched_regs as *mut SavedRegs;
			let to = &(*inner_ptr).coro_regs as *const SavedRegs;
			js2wasm_coro_switch(from, to);
		}

		ACTIVE_CORO.with(|c| c.set(prev_active));
		if !attached_sess.is_null() {
			unsafe {
				restore_exec_slots((*attached_sess).vmctx_mut_ptr(), &sched_slots);
			}
		}

		let (status, result_out, auto_reap) = {
			let coro = self.coroutines.get_mut(&id).expect("coro disappeared");
			let res = match coro.inner.status {
				CoroStatus::Suspended => {
					let reason = coro.inner.suspend_reason.take().unwrap_or(SuspendReason::Yield);
					match &reason {
						SuspendReason::Yield => {
							coro.inner.status = CoroStatus::Ready;
							self.ready.push_back(id);
						}
						SuspendReason::Sleep { wake_at } => {
							self.timer_wheel.push(Reverse((*wake_at, id)));
						}
						SuspendReason::HostCall {
							call_id,
							kind,
							arg_json,
						} => {
							self.pending_io.insert(*call_id, id);
							self.outbound_calls.push_back(PendingHostCall {
								call_id: *call_id,
								coro_id: id,
								kind: kind.clone(),
								arg_json: arg_json.clone(),
							});
						}
					}
					ResumeResult::Suspended(reason)
				}
				CoroStatus::Done => {
					let val = match &coro.inner.result {
						Some(Ok(v)) => v.clone(),
						_ => "null".to_owned(),
					};
					ResumeResult::Done(val)
				}
				CoroStatus::Killed => ResumeResult::Error("killed".to_owned()),
				CoroStatus::Error => {
					let msg = match &coro.inner.result {
						Some(Err(e)) => e.clone(),
						_ => "error".to_owned(),
					};
					ResumeResult::Error(msg)
				}
				CoroStatus::Ready | CoroStatus::Running => {
					ResumeResult::Error("invalid coroutine state after switch".to_owned())
				}
			};
			(coro.inner.status, res, coro.inner.auto_reap)
		};
		if auto_reap && matches!(status, CoroStatus::Done | CoroStatus::Error | CoroStatus::Killed) {
			self.coroutines.remove(&id);
		}
		result_out
	}

	/// Return the current lifecycle status of coroutine `id`.
	pub fn coro_status(&self, id: CoroId) -> Option<CoroStatus> {
		self.coroutines.get(&id).map(|c| c.inner.status)
	}

	/// Return the final JSON value or error string if the coroutine has finished.
	pub fn coro_value_json(&self, id: CoroId) -> Option<String> {
		let coro = self.coroutines.get(&id)?;
		match &coro.inner.result {
			Some(Ok(v)) => Some(v.clone()),
			Some(Err(e)) => {
				let mut out = String::with_capacity(e.len() + 12);
				out.push_str("{\"error\":\"");
				push_json_escaped(&mut out, e);
				out.push_str("\"}");
				Some(out)
			}
			None => None,
		}
	}

	/// Return captured logs from coroutine `id`.
	pub fn coro_logs(&self, id: CoroId) -> Option<Vec<String>> {
		self.coroutines.get(&id).map(|c| c.inner.logs.clone())
	}

	/// Return a thread-safe `TrapHandle` that can abort a tight `while(true)`
	/// loop in coroutine `id` from another thread.
	pub fn trap_handle(&self, id: CoroId) -> Option<TrapHandle> {
		self.coroutines.get(&id).map(|c| c.inner.trap.clone())
	}

	/// Kill coroutine `id`: set its termination trap flag, remove it from the
	/// ready queue and pending I/O map, and mark it `Killed`.
	pub fn coro_kill(&mut self, id: CoroId) -> bool {
		let Some(coro) = self.coroutines.get_mut(&id) else {
			return false;
		};
		coro.inner.killed = true;
		coro.inner.trap.set_terminated();
		coro.inner.status = CoroStatus::Killed;
		if coro.inner.result.is_none() {
			coro.inner.result = Some(Err("killed".to_owned()));
		}
		self.ready.retain(|&cid| cid != id);
		self.pending_io.retain(|_, &mut cid| cid != id);
		true
	}

	/// Run one ready coroutine (after pumping completions and expired timers).
	/// Returns `true` if work was done, `false` if no coroutine is currently ready.
	pub fn step(&mut self) -> bool {
		self.pump_events();
		let Some(id) = self.ready.pop_front() else {
			return false;
		};
		let _ = self.coro_resume(id);
		true
	}

	/// Return how long until the next timer wheel entry expires, if any.
	pub fn next_timer_wait(&self) -> Option<Duration> {
		let Reverse((wake_at, _)) = self.timer_wheel.peek()?;
		Some(wake_at.saturating_duration_since(Instant::now()))
	}

	/// Number of coroutines currently awaiting a host round-trip reply.
	pub fn pending_io_count(&self) -> usize {
		self.pending_io.len()
	}

	/// Number of coroutines currently ready to run.
	pub fn ready_count(&self) -> usize {
		self.ready.len()
	}

	/// Drain all currently ready coroutines until none are ready (suspended
	/// coroutines waiting on timers or host calls remain parked).
	pub fn run_until_idle(&mut self) -> usize {
		let mut steps = 0usize;
		while self.step() {
			steps += 1;
		}
		steps
	}
}

fn push_json_escaped(out: &mut String, s: &str) {
	const HEX: &[u8; 16] = b"0123456789abcdef";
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
}

fn json_quote(s: &str) -> String {
	let mut out = String::with_capacity(s.len() + 2);
	out.push('"');
	push_json_escaped(&mut out, s);
	out.push('"');
	out
}

// ---------------------------------------------------------------------------
// C ABI (unified with Js2wasmSession)
// ---------------------------------------------------------------------------

/// Unified opaque session type: a coroutine session IS a `Js2wasmSession`,
/// sharing `Js2wasmHostBindings`, `VmContext`, linear memory, and globals.
pub type CoroSession = Js2wasmSession;

/// Serialize pending outbound host calls as a JSON array:
/// `[{"call_id":1,"coro_id":1,"kind":"...","arg_json":...}, ...]`
pub fn format_outbound_calls_json(calls: &[PendingHostCall]) -> String {
	let cap: usize = 2 + calls
		.iter()
		.map(|c| 48 + c.kind.len() + c.arg_json.len())
		.sum::<usize>();
	let mut out = String::with_capacity(cap);
	out.push('[');
	for (i, call) in calls.iter().enumerate() {
		if i > 0 {
			out.push(',');
		}
		let trimmed = call.arg_json.trim();
		let arg = if trimmed.is_empty() { "null" } else { trimmed };
		out.push_str("{\"call_id\":");
		crate::push_u64_dec(&mut out, call.call_id);
		out.push_str(",\"coro_id\":");
		crate::push_u64_dec(&mut out, call.coro_id);
		out.push_str(",\"kind\":\"");
		push_json_escaped(&mut out, &call.kind);
		out.push_str("\",\"arg_json\":");
		out.push_str(arg);
		out.push('}');
	}
	out.push(']');
	out
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_coro_session_create() -> *mut CoroSession {
	Box::into_raw(Box::new(Js2wasmSession::new(None, None, std::ptr::null_mut())))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_coro_session_destroy(sess: *mut CoroSession) {
	if !sess.is_null() {
		unsafe { drop(Box::from_raw(sess)) };
	}
}

/// Spawn a JS coroutine into `sess`. Returns its handle (`> 0`) or `0` on error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_spawn_coro(
	sess: *mut CoroSession,
	src_ptr: *const u8,
	src_len: usize,
	url_ptr: *const u8,
	url_len: usize,
) -> u64 {
	if sess.is_null() {
		return 0;
	}
	let src_slice = if src_ptr.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src_ptr, src_len) }
	};
	let Ok(src) = std::str::from_utf8(src_slice) else {
		return 0;
	};
	let url = if url_ptr.is_null() || url_len == 0 {
		"coro.js"
	} else {
		let s = unsafe { std::slice::from_raw_parts(url_ptr, url_len) };
		std::str::from_utf8(s).unwrap_or("coro.js")
	};
	let session = unsafe { &mut *sess };
	session.spawn_coro_js(src, url)
}

/// Resume coroutine `handle` once inside `sess`.
/// Returns `CoroStatus` (`0..=5`) or `-1` if `sess` is null / `handle` invalid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_resume_coro(sess: *mut CoroSession, handle: u64) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let session = unsafe { &mut *sess };
	if session.scheduler.coro_status(handle).is_none() {
		return -1;
	}
	let _ = session.resume_coro(handle);
	session
		.scheduler
		.coro_status(handle)
		.map_or(-1, |s| s as i32)
}

/// Poll the status and optional terminal JSON value of coroutine `handle`.
/// If `out_value_json` is non-null and a terminal value exists, writes a
/// heap-allocated NUL-terminated UTF-8 C string that the caller frees via
/// `js2wasm_coro_free_cstr`.
///
/// Returns `0` on success, `-1` on null `sess` or unknown `handle`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_poll_coro(
	sess: *mut CoroSession,
	handle: u64,
	out_status: *mut i32,
	out_value_json: *mut *mut c_char,
) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let session = unsafe { &mut *sess };
	session.scheduler.pump_events();
	let Some(status) = session.scheduler.coro_status(handle) else {
		return -1;
	};
	if !out_status.is_null() {
		unsafe { *out_status = status as i32 };
	}
	if !out_value_json.is_null() {
		let ptr = match session.scheduler.coro_value_json(handle) {
			Some(json) => CString::new(json).map_or(std::ptr::null_mut(), CString::into_raw),
			None => std::ptr::null_mut(),
		};
		unsafe { *out_value_json = ptr };
	}
	0
}

/// Kill coroutine `handle`, setting its termination trap flag.
/// Returns `0` if killed, `-1` if `sess` is null or `handle` unknown.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_kill_coro(sess: *mut CoroSession, handle: u64) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let session = unsafe { &mut *sess };
	if session.scheduler.coro_kill(handle) {
		0
	} else {
		-1
	}
}

/// Deliver an asynchronous host/browser reply for `call_id`.
/// Thread-safe: may be called from any C thread while the worker thread runs
/// other coroutines.
/// Returns `0` on success, `-1` on invalid arguments.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_answer_host_call(
	sess: *mut CoroSession,
	call_id: u64,
	payload_json: *const u8,
	payload_len: usize,
) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let slice = if payload_json.is_null() || payload_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(payload_json, payload_len) }
	};
	let Ok(payload) = std::str::from_utf8(slice) else {
		return -1;
	};
	let session = unsafe { &*sess };
	session.scheduler.answer_host_call(call_id, payload);
	0
}

/// Drain all pending outbound host round-trip requests emitted by suspended
/// coroutines as a UTF-8 JSON array into `out_buf` (not NUL-terminated):
/// `[{"call_id":1,"coro_id":1,"kind":"...","arg_json":...}, ...]`
///
/// Return codes:
/// - `0`: success (`*out_len` bytes written to `out_buf`)
/// - `-1`: null `sess`, null `out_len`, or null `out_buf` when `out_cap > 0`
/// - `-2`: `out_cap` too small; `*out_len` receives the required byte count
///   and the pending calls are preserved at the front of the queue.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_drain_outbound_calls(
	sess: *mut CoroSession,
	out_buf: *mut u8,
	out_cap: usize,
	out_len: *mut usize,
) -> i32 {
	if sess.is_null() || out_len.is_null() || (out_buf.is_null() && out_cap > 0) {
		return -1;
	}
	let session = unsafe { &mut *sess };
	let calls = session.scheduler.drain_outbound_calls();
	let json = format_outbound_calls_json(&calls);
	let bytes = json.as_bytes();
	unsafe { *out_len = bytes.len() };
	if out_cap < bytes.len() {
		session.scheduler.requeue_outbound_calls_front(calls);
		return -2;
	}
	if !bytes.is_empty() {
		unsafe {
			std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, bytes.len());
		}
	}
	0
}

/// Step all currently ready coroutines once after pumping timers/completions.
/// Returns the number of coroutine slices executed, or `-1` on null `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_step_coros(sess: *mut CoroSession) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let session = unsafe { &mut *sess };
	session.step_coros() as i32
}

/// Free a C string returned by `js2wasm_session_poll_coro`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_coro_free_cstr(ptr: *mut c_char) {
	if !ptr.is_null() {
		unsafe { drop(CString::from_raw(ptr)) };
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
	use super::*;
	use std::ffi::CStr;
	use std::sync::atomic::AtomicUsize;
	use std::thread;

	#[test]
	fn coro_lifecycle_yield_and_resume() {
		let mut sched = CoroScheduler::new();
		let trace = Arc::new(Mutex::new(Vec::<String>::new()));

		let t1 = trace.clone();
		let c1 = sched
			.coro_create(move || {
				let id = coro_current().unwrap();
				t1.lock().unwrap().push(format!("c{id}:a"));
				coro_yield(SuspendReason::Yield)?;
				t1.lock().unwrap().push(format!("c{id}:b"));
				Ok("\"done1\"".to_owned())
			})
			.unwrap();

		let t2 = trace.clone();
		let c2 = sched
			.coro_create(move || {
				let id = coro_current().unwrap();
				t2.lock().unwrap().push(format!("c{id}:a"));
				coro_yield(SuspendReason::Yield)?;
				t2.lock().unwrap().push(format!("c{id}:b"));
				Ok("\"done2\"".to_owned())
			})
			.unwrap();

		assert_eq!(sched.coro_status(c1), Some(CoroStatus::Ready));
		assert_eq!(sched.coro_status(c2), Some(CoroStatus::Ready));
		sched.run_until_idle();

		assert_eq!(sched.coro_status(c1), Some(CoroStatus::Done));
		assert_eq!(sched.coro_status(c2), Some(CoroStatus::Done));
		assert_eq!(
			*trace.lock().unwrap(),
			vec![
				format!("c{c1}:a"),
				format!("c{c2}:a"),
				format!("c{c1}:b"),
				format!("c{c2}:b"),
			]
		);
	}

	#[test]
	fn coro_parallel_host_roundtrips_overlap_wall_time() {
		let n = 8usize;
		let delay = Duration::from_millis(80);
		let mut sched = CoroScheduler::new();
		let mut ids = Vec::with_capacity(n);

		for i in 0..n {
			let id = sched
				.coro_create(move || {
					let kind = match i % 4 {
						0 => "permission.query",
						1 => "notification.requestPermission",
						2 => "dialog.alert",
						_ => "file.showOpenFilePicker",
					};
					let arg = format!("{{\"idx\":{i}}}");
					let reply = coro_await_host(kind, &arg)?;
					Ok(reply)
				})
				.unwrap();
			ids.push(id);
		}

		let start = Instant::now();
		// Kick off all N coroutines; each suspends immediately on its host call.
		sched.run_until_idle();
		assert_eq!(sched.pending_io_count(), n);

		let calls = sched.drain_outbound_calls();
		assert_eq!(calls.len(), n);

		// Simulate N independent browser replies arriving concurrently after `delay`.
		let q = sched.completion_handle();
		let mut workers = Vec::with_capacity(n);
		for call in calls {
			let q_clone = q.clone();
			workers.push(thread::spawn(move || {
				thread::sleep(delay);
				q_clone.push(
					call.call_id,
					format!("{{\"granted\":true,\"coro\":{}}}", call.coro_id),
				);
			}));
		}

		// Drive scheduler until all N complete (never blocking inside a coroutine).
		loop {
			sched.run_until_idle();
			let done = ids
				.iter()
				.filter(|&&id| sched.coro_status(id) == Some(CoroStatus::Done))
				.count();
			if done == n {
				break;
			}
			thread::sleep(Duration::from_millis(2));
		}
		let elapsed = start.elapsed();

		for w in workers {
			w.join().unwrap();
		}

		eprintln!(
			"[coro proof] {n} concurrent host round-trips ({} ms each) finished in {:.1} ms (serial would be {} ms)",
			delay.as_millis(),
			elapsed.as_secs_f64() * 1000.0,
			n as u128 * delay.as_millis(),
		);
		assert!(
			elapsed < Duration::from_millis(250),
			"expected ~80 ms wall time for {n} overlapped round-trips, got {elapsed:?}"
		);
	}

	#[test]
	fn coro_computes_while_sibling_awaits_host() {
		let delay = Duration::from_millis(80);
		let mut sched = CoroScheduler::new();
		let work_iters = Arc::new(AtomicUsize::new(0));
		let work_done_before_reply = Arc::new(Cell::new(false));
		let _ = &work_done_before_reply;

		let waiter = sched
			.coro_create(|| {
				let ans = coro_await_host("dialog.confirm", "{\"msg\":\"continue?\"}")?;
				Ok(ans)
			})
			.unwrap();

		let iters_ref = work_iters.clone();
		let worker = sched
			.coro_create(move || {
				let mut acc: u64 = 0;
				for i in 0..50_000u64 {
					acc = acc.wrapping_add(i.wrapping_mul(31));
					if i % 10_000 == 9_999 {
						iters_ref.fetch_add(10_000, Ordering::Release);
						coro_yield(SuspendReason::Yield)?;
					}
				}
				Ok(format!("{{\"sum\":{acc}}}"))
			})
			.unwrap();

		let start = Instant::now();
		// Step once so `waiter` emits its host call and parks.
		assert!(sched.step());
		assert_eq!(sched.coro_status(waiter), Some(CoroStatus::Suspended));
		let call = sched.take_outbound_call().expect("expected outbound host call");

		// Spawn browser reply arriving after `delay`.
		let q = sched.completion_handle();
		let reply_thread = thread::spawn(move || {
			thread::sleep(delay);
			q.push(call.call_id, "{\"ok\":true}".to_owned());
		});

		// Run compute coroutine immediately while `waiter` is parked on the browser.
		sched.run_until_idle();
		let compute_elapsed = start.elapsed();
		assert_eq!(sched.coro_status(worker), Some(CoroStatus::Done));
		assert_eq!(sched.coro_status(waiter), Some(CoroStatus::Suspended));
		assert_eq!(work_iters.load(Ordering::Acquire), 50_000);

		// Wait for reply and finish `waiter`.
		while sched.coro_status(waiter) != Some(CoroStatus::Done) {
			sched.run_until_idle();
			thread::sleep(Duration::from_millis(2));
		}
		let total_elapsed = start.elapsed();
		reply_thread.join().unwrap();

		eprintln!(
			"[coro proof] compute sibling finished in {:.2} ms while waiter awaited {} ms host call (total {:.1} ms)",
			compute_elapsed.as_secs_f64() * 1000.0,
			delay.as_millis(),
			total_elapsed.as_secs_f64() * 1000.0,
		);
		assert!(compute_elapsed < delay);
		assert_eq!(
			sched.coro_value_json(waiter).as_deref(),
			Some("{\"ok\":true}")
		);
	}

	#[test]
	fn coro_timer_wheel_sleeps_concurrently() {
		let mut sched = CoroScheduler::new();
		let start = Instant::now();
		let ids: Vec<CoroId> = (0..4)
			.map(|i| {
				sched
					.coro_create(move || {
						coro_sleep_ms(40)?;
						Ok(format!("{i}"))
					})
					.unwrap()
			})
			.collect();

		loop {
			sched.run_until_idle();
			if ids
				.iter()
				.all(|&id| sched.coro_status(id) == Some(CoroStatus::Done))
			{
				break;
			}
			let wait = sched
				.next_timer_wait()
				.unwrap_or(Duration::from_millis(5))
				.min(Duration::from_millis(10));
			thread::sleep(wait);
		}
		let elapsed = start.elapsed();
		eprintln!(
			"[coro proof] 4 concurrent 40 ms timer sleeps finished in {:.1} ms",
			elapsed.as_secs_f64() * 1000.0
		);
		assert!(elapsed >= Duration::from_millis(35));
		assert!(elapsed < Duration::from_millis(150));
	}

	#[test]
	fn coro_terminate_infinite_js_loop() {
		let mut sched = CoroScheduler::new();
		let id = sched.coro_create_js("while (true) {}", "spin.js");
		let trap = sched.trap_handle(id).expect("trap handle");

		let start = Instant::now();
		let killer = thread::spawn(move || {
			thread::sleep(Duration::from_millis(30));
			trap.set_terminated();
		});

		let res = sched.coro_resume(id);
		let elapsed = start.elapsed();
		killer.join().unwrap();

		eprintln!(
			"[coro proof] while(true) JIT coroutine terminated in {:.1} ms -> {:?}",
			elapsed.as_secs_f64() * 1000.0,
			res
		);
		assert!(matches!(res, ResumeResult::Error(_)));
		assert_eq!(sched.coro_status(id), Some(CoroStatus::Error));
		assert!(elapsed < Duration::from_secs(10));
	}

	#[test]
	fn coro_c_abi_spawn_resume_poll_kill_and_answer() {
		let sess = unsafe { js2wasm_coro_session_create() };
		assert!(!sess.is_null());

		let src = b"console.log('coro-c-abi');";
		let url = b"c_abi_coro.js";
		let h = unsafe {
			js2wasm_session_spawn_coro(sess, src.as_ptr(), src.len(), url.as_ptr(), url.len())
		};
		assert!(h > 0);

		let st = unsafe { js2wasm_session_resume_coro(sess, h) };
		assert_eq!(st, CoroStatus::Done as i32);

		let mut out_status: i32 = -1;
		let mut out_val: *mut c_char = std::ptr::null_mut();
		assert_eq!(
			unsafe { js2wasm_session_poll_coro(sess, h, &mut out_status, &mut out_val) },
			0
		);
		assert_eq!(out_status, CoroStatus::Done as i32);
		assert!(!out_val.is_null());
		let json = unsafe { CStr::from_ptr(out_val) }.to_str().unwrap().to_owned();
		unsafe { js2wasm_coro_free_cstr(out_val) };
		assert_eq!(json, "{\"logs\":[\"coro-c-abi\"]}");

		// Answer host call C ABI sanity check
		let reply = b"{\"allowed\":true}";
		assert_eq!(
			unsafe { js2wasm_session_answer_host_call(sess, 999, reply.as_ptr(), reply.len()) },
			0
		);

		// Kill a ready coroutine before it runs
		let spin = b"while (true) {}";
		let h2 = unsafe {
			js2wasm_session_spawn_coro(sess, spin.as_ptr(), spin.len(), url.as_ptr(), url.len())
		};
		assert_eq!(unsafe { js2wasm_session_kill_coro(sess, h2) }, 0);
		assert_eq!(
			unsafe { js2wasm_session_resume_coro(sess, h2) },
			CoroStatus::Killed as i32
		);

		unsafe { js2wasm_coro_session_destroy(sess) };
	}

	#[test]
	fn coro_js_jit_frame_suspends_and_resumes_on_host_call() {
		let mut sched = CoroScheduler::new();
		let waiter_js = r#"
			let x = 20;
			let ans = __rw_coro_await_host("notification.requestPermission", "ask");
			let y = x + 22;
			console.log("ans=" + ans + ",sum=" + y);
		"#;
		let compute_js = r#"
			let s = 0;
			let i = 1;
			while (i <= 100) {
				s = s + i;
				i = i + 1;
			}
			console.log("compute=" + s);
		"#;
		let w = sched.coro_create_js(waiter_js, "waiter.js");
		let c = sched.coro_create_js(compute_js, "compute.js");

		let start = Instant::now();
		// Step `waiter`: compiles JS -> WASM -> Cranelift JIT, enters `__vdom_main`,
		// keeps local `x = 20` on the coroutine's native JIT stack, calls
		// `__rw_coro_await_host`, and suspends mid-frame.
		assert!(sched.step());
		assert_eq!(sched.coro_status(w), Some(CoroStatus::Suspended));
		let call = sched
			.take_outbound_call()
			.expect("expected outbound __rw_coro_await_host call");
		assert_eq!(call.kind, "notification.requestPermission");

		// Step `compute`: runs to completion while `waiter` is suspended.
		assert!(sched.step());
		assert_eq!(sched.coro_status(c), Some(CoroStatus::Done));
		assert_eq!(sched.coro_logs(c).as_deref(), Some(&["compute=5050".to_owned()][..]));
		assert_eq!(sched.coro_status(w), Some(CoroStatus::Suspended));

		// Reply arrives from host; `waiter` resumes with local `x = 20` intact.
		sched.answer_host_call(call.call_id, "\"granted\"");
		sched.run_until_idle();
		let elapsed = start.elapsed();

		assert_eq!(sched.coro_status(w), Some(CoroStatus::Done));
		assert_eq!(
			sched.coro_logs(w).as_deref(),
			Some(&["ans=granted,sum=42".to_owned()][..])
		);
		eprintln!(
			"[coro proof] JS JIT mid-frame suspend/resume (waiter suspended, compute=5050 ran, waiter resumed with ans=granted,sum=42) in {:.1} ms",
			elapsed.as_secs_f64() * 1000.0
		);
	}
}
