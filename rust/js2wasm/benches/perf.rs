use std::time::Instant;

use js2wasm::compile_js_to_wasm;

const BENCHES: &[(&str, &str)] = &[
	(
		"int_loop_10m",
		"let s = 0; for (let i = 0; i < 10000000; i++) { s = s + i; } console.log(s);",
	),
	(
		"int_i32_10m",
		"let s = 0; for (let i = 0; i < 10000000; i++) { s = (s + i) | 0; } console.log(s);",
	),
	(
		"bitwise_10m",
		"let s = 1234567; for (let i = 0; i < 10000000; i++) { s = ((s ^ i) + ((s << 3) & 0xffff)) | 0; } console.log(s);",
	),
	(
		"arr_sum_1m",
		"let a = []; for (let i = 0; i < 1000000; i++) { a.push(i); } let s = 0; for (let i = 0; i < 1000000; i++) { s = s + a[i]; } console.log(s);",
	),
	(
		"str_build_10k",
		"let s = \"\"; for (let i = 0; i < 10000; i++) { s = s + \"a\" + \"b\" + i; } console.log(s.length);",
	),
	(
		"helper_5m",
		"function add1(x) { return x + 1; } let s = 0; for (let i = 0; i < 5000000; i++) { s = s + add1(i); } console.log(s);",
	),
	(
		"rem_loop_10m",
		"let s = 0; for (let i = 0; i < 10000000; i++) { s = s + (i % 7); } console.log(s);",
	),
];

fn main() {
	for (name, src) in BENCHES {
		let t0 = Instant::now();
		let out = compile_js_to_wasm(src, &format!("{name}.js"))
			.unwrap_or_else(|e| panic!("{name} failed to compile: {e}"));
		let dt_us = t0.elapsed().as_micros();
		assert_eq!(
			&out.wasm_binary[0..8],
			&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
		);
		println!(
			"{name:16} compile={dt_us:6}us wasm_bytes={:6} funcs={}",
			out.wasm_binary.len(),
			out.function_count
		);
	}
}
