//! End-to-end smoke binary for `js2wasm_runner`:
//! compiles real JS -> MVP WASM -> Cranelift JIT native code and prints
//! captured logs, binary sink frames, and nonzero exit code on throw.

use js2wasm_runner::run_js;

fn main() {
	let script = r#"
		function encodePacket(base) {
			const arr = [0x53, 0x54, 0x4d, 0x50];
			arr.push(base + 1);
			arr.push(base + 2);
			return arr;
		}
		const pkt = encodePacket(40);
		console.log("smoke: packet ready, len=" + pkt.length);
		__rw_log(1, "smoke: sending binary frame");
		const n = __rw_send_binary(pkt);
		console.log("smoke: sink accepted " + n + " bytes");
		throw new RangeError("smoke-intentional-throw");
	"#;

	let res = run_js(script, "smoke_e2e.js").expect("compile + JIT execution failed");
	println!("wasm_bytes: {} (header={:02x?})", res.compiled.wasm_binary.len(), &res.compiled.wasm_binary[0..8]);
	println!("exit_code: {}", res.exit_code);
	println!("logs ({}):", res.logs.len());
	for (i, line) in res.logs.iter().enumerate() {
		println!("  [{i}] {line}");
	}
	println!("binary_frames ({}):", res.binary_frames.len());
	for (i, frame) in res.binary_frames.iter().enumerate() {
		println!("  [{i}] {:02x?}", frame);
	}
	if let Some(err) = &res.error {
		println!("error: {}: {} (loc_idx={})", err.name, err.message, err.loc_idx);
	}
}
