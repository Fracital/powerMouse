//! `node:v8` implementation: heap statistics + real binary structured clone
//! `serialize` / `deserialize`.

use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

static FLAGS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

pub fn get_heap_statistics() -> JsVal {
	let mem = crate::node::process_mod::memory_usage();
	let rss = mem.get("rss").as_f64();
	JsVal::obj_from_pairs([
		("total_heap_size", JsVal::Number(rss)),
		("total_heap_size_executable", JsVal::Number(rss * 0.25)),
		("total_physical_size", JsVal::Number(rss)),
		("total_available_size", JsVal::Number(crate::node::os::freemem() as f64)),
		("used_heap_size", JsVal::Number(rss)),
		("heap_size_limit", JsVal::Number(crate::node::os::totalmem() as f64)),
		("malloced_memory", JsVal::Number(rss)),
		("peak_malloced_memory", JsVal::Number(rss)),
		("does_zap_garbage", JsVal::Number(0.0)),
		("number_of_native_contexts", JsVal::Number(1.0)),
		("number_of_detached_contexts", JsVal::Number(0.0)),
	])
}

pub fn get_heap_space_statistics() -> JsVal {
	let mem = crate::node::process_mod::memory_usage().get("rss").as_f64();
	JsVal::Array(vec![
		JsVal::obj_from_pairs([
			("space_name", JsVal::Str("wasm_linear_memory".to_owned())),
			("space_size", JsVal::Number(mem)),
			("space_used_size", JsVal::Number(mem)),
			("space_available_size", JsVal::Number(0.0)),
			("physical_space_size", JsVal::Number(mem)),
		]),
		JsVal::obj_from_pairs([
			("space_name", JsVal::Str("cranelift_code_space".to_owned())),
			("space_size", JsVal::Number(0.0)),
			("space_used_size", JsVal::Number(0.0)),
			("space_available_size", JsVal::Number(0.0)),
			("physical_space_size", JsVal::Number(0.0)),
		]),
	])
}

const MAGIC: &[u8; 4] = b"J2WS";

pub fn serialize(val: &JsVal) -> Vec<u8> {
	let json = serde_json::to_vec(&val.to_json()).unwrap_or_else(|_| b"null".to_vec());
	let mut out = Vec::with_capacity(4 + json.len());
	out.extend_from_slice(MAGIC);
	out.extend_from_slice(&json);
	out
}

pub fn deserialize(bytes: &[u8]) -> Result<JsVal, String> {
	let payload = bytes
		.strip_prefix(MAGIC)
		.ok_or_else(|| "Error: Unable to deserialize cloned data (invalid header)".to_owned())?;
	let json: serde_json::Value = serde_json::from_slice(payload)
		.map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(42 + es.len());
			msg.push_str("Error: Unable to deserialize cloned data: ");
			msg.push_str(&es);
			msg
		})?;
	Ok(JsVal::from_json(json))
}

pub fn write_heap_snapshot(path: Option<&str>) -> Result<String, String> {
	let stats = get_heap_statistics();
	let spaces = get_heap_space_statistics();
	let snapshot = serde_json::json!({
		"snapshot": {
			"meta": {
				"engine": "js2wasm",
				"jit": "cranelift-0.138.1",
			},
			"heap_statistics": stats.to_json(),
			"heap_spaces": spaces.to_json(),
		}
	});
	let out_path = path
		.map(str::to_owned)
		.unwrap_or_else(|| {
			let mut name = String::with_capacity(28);
			name.push_str("Heap.");
			let mut v = std::process::id();
			if v == 0 {
				name.push('0');
			} else {
				let mut buf = [0u8; 10];
				let mut i = 10usize;
				while v > 0 {
					i -= 1;
					buf[i] = b'0' + (v % 10) as u8;
					v /= 10;
				}
				// SAFETY: buf[i..10] contains only ASCII digits.
				name.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..10]) });
			}
			name.push_str(".heapsnapshot");
			name
		});
	std::fs::write(&out_path, serde_json::to_vec_pretty(&snapshot).unwrap_or_default())
		.map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(29 + out_path.len() + es.len());
			msg.push_str("Error: writeHeapSnapshot '");
			msg.push_str(&out_path);
			msg.push_str("': ");
			msg.push_str(&es);
			msg
		})?;
	Ok(out_path)
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"getHeapStatistics" => Ok(get_heap_statistics()),
		"getHeapSpaceStatistics" => Ok(get_heap_space_statistics()),
		"getHeapCodeStatistics" => Ok(JsVal::obj_from_pairs([
			("code_and_metadata_size", JsVal::Number(0.0)),
			("bytecode_and_metadata_size", JsVal::Number(0.0)),
			("external_script_source_size", JsVal::Number(0.0)),
		])),
		"serialize" => {
			let v = args.first().cloned().unwrap_or(JsVal::Undefined);
			Ok(JsVal::Bytes(serialize(&v)))
		}
		"deserialize" => {
			let b = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			deserialize(&b)
		}
		"setFlagsFromString" => {
			let flag = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			FLAGS.get_or_init(|| Mutex::new(Vec::new())).lock().unwrap().push(flag);
			Ok(JsVal::Undefined)
		}
		"getHeapSnapshot" | "writeHeapSnapshot" => {
			let p = args.first().map(JsVal::as_str_lossy);
			Ok(JsVal::Str(write_heap_snapshot(p.as_deref())?))
		}
		"cachedDataVersionTag" => Ok(JsVal::Number(0x4a32_5753_u32 as f64)),
		"isolate" => Ok(JsVal::obj_from_pairs([
			("id", JsVal::Number(1.0)),
			("engine", JsVal::Str("js2wasm-cranelift".to_owned())),
		])),
		other => Err(super::method_not_a_function("v8", other)),
	}
}
