//! `node:process` implementation backed by real OS process APIs.

use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Instant;

use crate::value::JsVal;

static START_TIME: OnceLock<Instant> = OnceLock::new();

pub fn init_start_time() {
	let _ = START_TIME.get_or_init(Instant::now);
}

pub fn uptime_secs() -> f64 {
	START_TIME.get_or_init(Instant::now).elapsed().as_secs_f64()
}

pub fn hrtime_nanos() -> u128 {
	START_TIME.get_or_init(Instant::now).elapsed().as_nanos()
}

pub fn env_object() -> JsVal {
	let mut m = BTreeMap::new();
	for (k, v) in std::env::vars() {
		m.insert(k, JsVal::Str(v));
	}
	JsVal::Object(m)
}

pub fn versions_object() -> JsVal {
	JsVal::obj_from_pairs([
		("node", JsVal::Str("24.22.3".to_owned())),
		("js2wasm", JsVal::Str(env!("CARGO_PKG_VERSION").to_owned())),
		("cranelift", JsVal::Str("0.138.1".to_owned())),
		("oxc", JsVal::Str("0.158.0".to_owned())),
	])
}

pub fn memory_usage() -> JsVal {
	let mut rss_bytes: u64 = 0;
	if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
		if let Some(pages) = statm.split_ascii_whitespace().nth(1).and_then(|s| s.parse::<u64>().ok()) {
			rss_bytes = pages * 4096;
		}
	}
	JsVal::obj_from_pairs([
		("rss", JsVal::Number(rss_bytes as f64)),
		("heapTotal", JsVal::Number(rss_bytes as f64)),
		("heapUsed", JsVal::Number(rss_bytes as f64)),
		("external", JsVal::Number(0.0)),
		("arrayBuffers", JsVal::Number(0.0)),
	])
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"cwd" => Ok(JsVal::Str(
			std::env::current_dir()
				.map(|p| p.to_string_lossy().into_owned())
				.unwrap_or_else(|_| "/".to_owned()),
		)),
		"chdir" => {
			let dir = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			std::env::set_current_dir(&dir).map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(17 + dir.len() + es.len());
				msg.push_str("Error: chdir '");
				msg.push_str(&dir);
				msg.push_str("': ");
				msg.push_str(&es);
				msg
			})?;
			Ok(JsVal::Undefined)
		}
		"env" => Ok(env_object()),
		"argv" => Ok(JsVal::Array(
			std::env::args().map(JsVal::Str).collect(),
		)),
		"execPath" => Ok(JsVal::Str(
			std::env::current_exe()
				.map(|p| p.to_string_lossy().into_owned())
				.unwrap_or_default(),
		)),
		"pid" => Ok(JsVal::Number(std::process::id() as f64)),
		"ppid" => {
			#[cfg(unix)]
			let ppid = unsafe { libc::getppid() } as f64;
			#[cfg(not(unix))]
			let ppid = 0.0;
			Ok(JsVal::Number(ppid))
		}
		"platform" => Ok(JsVal::Str(crate::node::os::platform().to_owned())),
		"arch" => Ok(JsVal::Str(crate::node::os::arch().to_owned())),
		"version" => Ok(JsVal::Str(crate::cli::VERSION.to_owned())),
		"versions" => Ok(versions_object()),
		"uptime" => Ok(JsVal::Number(uptime_secs())),
		"hrtime" => {
			let ns = hrtime_nanos();
			let secs = (ns / 1_000_000_000) as f64;
			let rem = (ns % 1_000_000_000) as f64;
			Ok(JsVal::Array(vec![JsVal::Number(secs), JsVal::Number(rem)]))
		}
		"memoryUsage" => Ok(memory_usage()),
		"title" => Ok(JsVal::Str("js2wasm".to_owned())),
		"exit" => {
			let code = args.first().map(JsVal::as_i64).unwrap_or(0) as i32;
			let mut msg = String::with_capacity(28);
			msg.push_str("__PROCESS_EXIT__:");
			if code < 0 {
				msg.push('-');
			}
			let mut v = code.unsigned_abs();
			if v == 0 {
				msg.push('0');
			} else {
				let mut buf = [0u8; 10];
				let mut i = 10usize;
				while v > 0 {
					i -= 1;
					buf[i] = b'0' + (v % 10) as u8;
					v /= 10;
				}
				// SAFETY: buf[i..10] contains only ASCII digits.
				msg.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..10]) });
			}
			Err(msg)
		}
		other => Err(super::method_not_a_function("process", other)),
	}
}
