use js2wasm::compile_js_to_wasm;
use js2wasm_runner::interp;
use js2wasm_runner::jit::LazyCache;
use js2wasm_runner::jit::{LazyModule, compile_into_jit};
use js2wasm_runner::runtime::{HostState, STATIC_DATA_START, VmContext, WASM_PAGE_SIZE};
use js2wasm_runner::wasm::parse_module;
use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct InterpHarness {
	lazy: Arc<LazyModule>,
	main_idx: usize,
	host: Box<HostState>,
	vmctx: Box<VmContext>,
}

fn build_harness(src: &str, name: &str) -> InterpHarness {
	let compiled_wasm = compile_js_to_wasm(src, name).expect("compile js");
	let wasm = parse_module(&compiled_wasm.wasm_binary).expect("parse wasm");
	let compiled = compile_into_jit(&wasm).expect("compile jit");

	let n_imports = wasm.imports.len();
	let mut eager_ptrs = vec![std::ptr::null(); wasm.bodies.len()];
	for (i, slot) in eager_ptrs.iter_mut().enumerate() {
		if let Some(fid) = compiled.func_ids[n_imports + i] {
			*slot = compiled.jit.get_finalized_function(fid);
		}
	}
	let mut table_backing = vec![std::ptr::null(); wasm.table_min as usize];
	let lazy = Arc::new(LazyModule::new(Arc::new(wasm.clone()), eager_ptrs));

	let initial_pages = wasm.mem_min.max(1);
	let mut host = Box::new(HostState::new(initial_pages));
	for seg in &wasm.data_segments {
		let start = seg.offset as usize;
		let end = start + seg.bytes.len();
		host.mem_backing[start..end].copy_from_slice(&seg.bytes);
	}
	for elem in &wasm.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if slot >= table_backing.len() {
				table_backing.resize(slot + 1, std::ptr::null());
			}
			let local_idx = (fidx as usize) - n_imports;
			host.lazy_slots.insert(slot as u32, (lazy.clone(), local_idx));
		}
	}
	host.table_backing = table_backing;

	let _ = STATIC_DATA_START;
	let mut vmctx = Box::new(VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: (host.mem_backing.len() / WASM_PAGE_SIZE) as u32,
		mem_max_pages: 1024,
		table_len: host.table_backing.len() as u32,
		call_depth: 0,
		mem_ptr: host.mem_backing.as_mut_ptr(),
		mem_len: host.mem_backing.len(),
		table_ptr: host.table_backing.as_ptr(),
		host: &mut *host as *mut HostState,
	});
	// Keep host pointer valid after moving Box into struct (heap address is stable).
	vmctx.host = &mut *host as *mut HostState;

	let main_idx = wasm.export_func("__vdom_main").expect("__vdom_main") as usize - n_imports;
	InterpHarness {
		lazy,
		main_idx,
		host,
		vmctx,
	}
}

#[test]
fn interp_executes_js_closures_loops_floats_and_objects() {
	let src = r#"
		function makeCounter(start) {
			let n = start;
			return function(step) {
				let sum = 0;
				for (let i = 0; i < 5; i++) {
					n = n + step;
					sum = sum + n;
				}
				return sum;
			};
		}
		function callTwice(fn, x) {
			return fn(x) + fn(x + 1);
		}
		var __c = makeCounter(10);
		var __out = __c(2);
		var __nested = callTwice(function(v) { return v * 3; }, 4);
		var __flt = Math.sqrt(16) + 2.5;
		globalThis.__interp_res = String(__out) + ":" + String(__flt) + ":" + String(__nested);
	"#;
	let compiled_wasm = compile_js_to_wasm(src, "interp_test.js").expect("compile js");
	let wasm = parse_module(&compiled_wasm.wasm_binary).expect("parse wasm");
	let compiled = compile_into_jit(&wasm).expect("compile jit");

	// Build a LazyModule pointing at the eagerly compiled helpers (0..imports+helpers),
	// and execute JS func 0 (top-level script) directly through the interpreter!
	let n_imports = wasm.imports.len();
	let mut eager_ptrs = vec![std::ptr::null(); wasm.bodies.len()];
	for (i, slot) in eager_ptrs.iter_mut().enumerate() {
		if let Some(fid) = compiled.func_ids[n_imports + i] {
			*slot = compiled.jit.get_finalized_function(fid);
		}
	}
	// Mark all element-table user functions null so `call_indirect` routes through interp.
	let mut table_backing = vec![std::ptr::null(); wasm.table_min as usize];
	let lazy = Arc::new(LazyModule::new(Arc::new(wasm.clone()), eager_ptrs));

	let initial_pages = wasm.mem_min.max(1);
	let mut host = Box::new(HostState::new(initial_pages));
	for seg in &wasm.data_segments {
		let start = seg.offset as usize;
		let end = start + seg.bytes.len();
		host.mem_backing[start..end].copy_from_slice(&seg.bytes);
	}
	for elem in &wasm.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if slot >= table_backing.len() {
				table_backing.resize(slot + 1, std::ptr::null());
			}
			let local_idx = (fidx as usize) - n_imports;
			host.lazy_slots.insert(slot as u32, (lazy.clone(), local_idx));
		}
	}
	host.table_backing = table_backing;

	let _ = STATIC_DATA_START;
	let mut vmctx = Box::new(VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: (host.mem_backing.len() / WASM_PAGE_SIZE) as u32,
		mem_max_pages: 1024,
		table_len: host.table_backing.len() as u32,
		call_depth: 0,
		mem_ptr: host.mem_backing.as_mut_ptr(),
		mem_len: host.mem_backing.len(),
		table_ptr: host.table_backing.as_ptr(),
		host: &mut *host as *mut HostState,
	});

	// Run __vdom_main through the interpreter (which calls slot 0 via call_indirect -> interp!).
	let main_idx = wasm.export_func("__vdom_main").expect("__vdom_main") as usize - n_imports;
	let _ = unsafe { interp::exec_body(&mut *vmctx, &lazy, main_idx, &[]) };
	assert_eq!(
		vmctx.trapped.load(std::sync::atomic::Ordering::Acquire),
		0,
		"interp trapped: {:?}",
		host.error
	);
	let val = host.globals.get("__interp_res").copied().expect("__interp_res missing");
	let s = unsafe { js2wasm_runner::runtime::format_js_val(&*vmctx, val) };
	println!("INTERP_PARITY_RES={s}");
	// makeCounter(10)(2) sums 12+14+16+18+20 = 80; Math.sqrt(16)+2.5 = 6.5; callTwice = 12+15 = 27
	assert_eq!(s, "80:6.5:27");
}

#[test]
fn interp_executes_switch_and_nested_loops() {
	let src = r#"
		function pick(x) {
			switch (x) {
				case 0: return 10;
				case 1: return 20;
				case 2: return 30;
				case 3: return 40;
				default: return 99;
			}
		}
		var sw = [pick(0), pick(1), pick(2), pick(3), pick(7)].join(",");
		var total = 0;
		for (var i = 0; i < 6; i++) {
			for (var j = 0; j < 6; j++) {
				if (j === 2) continue;
				if (j === 5) break;
				if (i === 4 && j === 3) break;
				total += i * 10 + j;
			}
		}
		globalThis.__sw_loop_res = sw + "|" + String(total);
	"#;
	let mut h = build_harness(src, "interp_sw_loop.js");
	let _ = unsafe { interp::exec_body(&mut *h.vmctx, &h.lazy, h.main_idx, &[]) };
	assert_eq!(
		h.vmctx.trapped.load(Ordering::Acquire),
		0,
		"interp trapped: {:?}",
		h.host.error
	);
	let val = h
		.host
		.globals
		.get("__sw_loop_res")
		.copied()
		.expect("__sw_loop_res missing");
	let s = unsafe { js2wasm_runner::runtime::format_js_val(&*h.vmctx, val) };
	println!("INTERP_SW_LOOP_RES={s}");
	// i=0: 0+1+3+4=8; i=1: 48; i=2: 88; i=3: 128; i=4: 40+41=81; i=5: 208; total=561
	assert_eq!(s, "10,20,30,40,99|561");
}

#[test]
fn interp_br_table_opcode_and_jump_table() {
	// Directly test Wasm opcode 0x0e (br_table) with 3 labels + default.
	// (func (param i32) (result i32)
	//   (block (result i32)
	//     (block
	//       (block
	//         (block
	//           (local.get 0)
	//           (br_table 0 1 2 3))  ;; depth 0->+10, 1->+20, 2->+30, default->+99
	//         (i32.const 10) (br 2))
	//       (i32.const 20) (br 1))
	//     (i32.const 30) (br 0))
	//   (drop) (i32.const 99))
	// Wait: simpler void nested blocks that set local 1:
	// (func (param i32) (result i32) (local i32)
	//   (block
	//     (block
	//       (block
	//         (block
	//           (local.get 0)
	//           (br_table 0 1 2 3))
	//         (i32.const 10) (local.set 1) (br 2))
	//       (i32.const 20) (local.set 1) (br 1))
	//     (i32.const 30) (local.set 1) (br 0))
	//   (local.get 1))
	// Wait: for default=3, depth 3 jumps past outer block and leaves local 1 as 0.
	let code: Vec<u8> = vec![
		0x02, 0x40, // block $b3 (depth 3 from inner)
		0x02, 0x40, // block $b2 (depth 2)
		0x02, 0x40, // block $b1 (depth 1)
		0x02, 0x40, // block $b0 (depth 0)
		0x20, 0x00, // local.get 0
		0x0e, 0x03, 0x00, 0x01, 0x02, 0x03, // br_table [0, 1, 2] default 3
		0x0b, // end $b0
		0x41, 0x0a, // i32.const 10
		0x21, 0x01, // local.set 1
		0x0c, 0x02, // br $b3
		0x0b, // end $b1
		0x41, 0x14, // i32.const 20
		0x21, 0x01, // local.set 1
		0x0c, 0x01, // br $b3
		0x0b, // end $b2
		0x41, 0x1e, // i32.const 30
		0x21, 0x01, // local.set 1
		0x0b, // end $b3
		0x20, 0x01, // local.get 1
		0x0b, // end func
	];

	// Build a minimal valid Wasm module wrapping this function.
	let mut mod_bytes: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
	// Type section (id=1): 1 type (i32) -> (i32)
	let type_sec = [0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f];
	mod_bytes.push(0x01);
	mod_bytes.push(type_sec.len() as u8);
	mod_bytes.extend_from_slice(&type_sec);
	// Func section (id=3): 1 func of type 0
	let func_sec = [0x01, 0x00];
	mod_bytes.push(0x03);
	mod_bytes.push(func_sec.len() as u8);
	mod_bytes.extend_from_slice(&func_sec);
	// Code section (id=10): 1 body
	let mut body = vec![0x01, 0x01, 0x7f]; // 1 local decl: 1 x i32
	body.extend_from_slice(&code);
	let mut code_sec = vec![0x01, body.len() as u8];
	code_sec.extend_from_slice(&body);
	mod_bytes.push(0x0a);
	mod_bytes.push(code_sec.len() as u8);
	mod_bytes.extend_from_slice(&code_sec);

	let wasm = parse_module(&mod_bytes).expect("parse br_table wasm");
	// Verify JumpTable::build didn't misparse br_table immediates as block/end opcodes.
	let jt = interp::JumpTable::build(&wasm.bodies[0].code).expect("build jump table");
	assert_eq!(jt.end_after[0] as usize, code.len() - 3); // right after end $b3 (before local.get 1, end)

	let lazy = Arc::new(LazyModule::new(Arc::new(wasm), vec![std::ptr::null()]));
	let mut host = Box::new(HostState::new(1));
	let mut vmctx = Box::new(VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: 1,
		mem_max_pages: 1,
		table_len: 0,
		call_depth: 0,
		mem_ptr: host.mem_backing.as_mut_ptr(),
		mem_len: host.mem_backing.len(),
		table_ptr: std::ptr::null(),
		host: &mut *host as *mut HostState,
	});
	vmctx.host = &mut *host as *mut HostState;

	for (input, expected) in [(0, 10), (1, 20), (2, 30), (3, 0), (99, 0), (-1, 0)] {
		let res = unsafe {
			interp::exec_body(&mut *vmctx, &lazy, 0, &[interp::Val::I32(input)])
		}
		.expect("br_table returned None");
		let got = match res {
			interp::Val::I32(v) => v,
			other => panic!("expected I32, got {other:?}"),
		};
		assert_eq!(got, expected, "br_table({input})");
	}
}

#[test]
fn interp_terminate_interrupts_infinite_loop() {
	let src = r#"
		var x = 0;
		while (true) {
			x = (x + 1) | 0;
		}
	"#;
	let mut h = build_harness(src, "interp_inf_loop.js");
	let trapped_ptr = &h.vmctx.trapped as *const AtomicI32 as usize;
	let terminator = std::thread::spawn(move || {
		std::thread::sleep(Duration::from_millis(50));
		let trapped = unsafe { &*(trapped_ptr as *const AtomicI32) };
		trapped.store(1, Ordering::Release);
	});
	let start = Instant::now();
	let _ = unsafe { interp::exec_body(&mut *h.vmctx, &h.lazy, h.main_idx, &[]) };
	let elapsed = start.elapsed();
	terminator.join().expect("terminator thread");
	assert_eq!(h.vmctx.trapped.load(Ordering::Acquire), 1);
	println!("INTERP_TERMINATE_ELAPSED_MS={}", elapsed.as_millis());
	assert!(
		elapsed < Duration::from_secs(2),
		"terminate took too long: {elapsed:?}"
	);
}

#[test]
fn interp_tiered_jit_hot_closure_runs_fast() {
	let src = r#"
		function hot(n) {
			let acc = 0;
			for (let i = 0; i < 10; i++) {
				acc = (acc + n + i) | 0;
			}
			return acc;
		}
		var total = 0;
		for (let k = 0; k < 200; k++) {
			total = (total + hot(k)) | 0;
		}
		globalThis.__tiered_res = String(total);
	"#;
	let mut h = build_harness(src, "interp_tiered_jit.js");
	let start = Instant::now();
	let _ = unsafe { interp::exec_body(&mut *h.vmctx, &h.lazy, h.main_idx, &[]) };
	let elapsed = start.elapsed();
	assert_eq!(h.vmctx.trapped.load(Ordering::Acquire), 0);
	let val = h
		.host
		.globals
		.get("__tiered_res")
		.copied()
		.expect("__tiered_res missing");
	let got = unsafe { js2wasm_runner::runtime::format_js_val(&*h.vmctx, val) };
	// sum_{k=0..199} (10*k + 45) = 10*(199*200/2) + 200*45 = 199000 + 9000 = 208000
	println!(
		"INTERP_TIERED_RES={got} lazy_jit_compiled={} elapsed_ms={}",
		h.host.lazy_jit_compiled,
		elapsed.as_millis()
	);
	assert_eq!(got, "208000");
	assert!(elapsed < Duration::from_secs(2), "tiered JIT test too slow: {elapsed:?}");
}

#[test]
fn interp_pure_chunk_array_map_tiers_up_to_jit() {
	let src = r#"
		const box = { mul: 3 };
		function bump(x) {
			return ((x * box.mul) + 1) | 0;
		}
		var xs = [];
		for (let i = 0; i < 2000; i++) {
			xs.push(i);
		}
		var ys = xs.map(function(v) { return bump(v); });
		var sum = 0;
		for (let i = 0; i < ys.length; i++) {
			sum = (sum + ys[i]) | 0;
		}
		globalThis.__pure_map_res = String(sum);
	"#;
	let compiled_wasm = compile_js_to_wasm(src, "pure_chunk_map.js").expect("compile js");
	let wasm = parse_module(&compiled_wasm.wasm_binary).expect("parse wasm");
	let n_imports = wasm.imports.len();
	let eager_ptrs = vec![std::ptr::null(); wasm.bodies.len()];
	let lazy = Arc::new(LazyModule::new(Arc::new(wasm.clone()), eager_ptrs));
	let mut host = Box::new(HostState::new(wasm.mem_min.max(1)));
	for seg in &wasm.data_segments {
		let start = seg.offset as usize;
		let end = start + seg.bytes.len();
		host.mem_backing[start..end].copy_from_slice(&seg.bytes);
	}
	let mut table_backing = vec![std::ptr::null(); wasm.table_min as usize];
	for elem in &wasm.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if slot >= table_backing.len() {
				table_backing.resize(slot + 1, std::ptr::null());
			}
			let local_idx = (fidx as usize) - n_imports;
			host.lazy_slots.insert(slot as u32, (lazy.clone(), local_idx));
		}
	}
	host.table_backing = table_backing;
	let mut vmctx = Box::new(VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: (host.mem_backing.len() / WASM_PAGE_SIZE) as u32,
		mem_max_pages: 1024,
		table_len: host.table_backing.len() as u32,
		call_depth: 0,
		mem_ptr: host.mem_backing.as_mut_ptr(),
		mem_len: host.mem_backing.len(),
		table_ptr: host.table_backing.as_ptr(),
		host: &mut *host as *mut HostState,
	});
	vmctx.host = &mut *host as *mut HostState;
	let main_idx = wasm.export_func("__vdom_main").expect("__vdom_main") as usize - n_imports;

	let start = Instant::now();
	let _ = unsafe { interp::exec_body(&mut *vmctx, &lazy, main_idx, &[]) };
	let elapsed = start.elapsed();
	assert_eq!(vmctx.trapped.load(Ordering::Acquire), 0, "err={:?}", host.error);
	let val = host
		.globals
		.get("__pure_map_res")
		.copied()
		.expect("__pure_map_res missing");
	let got = unsafe { js2wasm_runner::runtime::format_js_val(&*vmctx, val) };
	// sum_{i=0..1999} (3*i + 1) = 3*(1999*2000/2) + 2000 = 5999000
	println!(
		"INTERP_PURE_MAP_RES={got} lazy_jit_compiled={} elapsed_ms={}",
		host.lazy_jit_compiled,
		elapsed.as_millis()
	);
	assert_eq!(got, "5999000");
	assert!(
		host.lazy_jit_compiled >= 1,
		"expected pure-interp Array.map callback to tier up to JIT"
	);
	assert!(elapsed < Duration::from_secs(2), "pure-chunk map test too slow: {elapsed:?}");
}
