//! `node:perf_hooks` implementation: real monotonic `performance.now()`, `mark`, `measure`.

use std::sync::{Mutex, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

use crate::value::JsVal;

#[derive(Clone)]
struct PerfEntry {
	name: String,
	entry_type: String,
	start_time: f64,
	duration: f64,
}

static ORIGIN: OnceLock<Instant> = OnceLock::new();
static TIME_ORIGIN_MS: OnceLock<f64> = OnceLock::new();
static ENTRIES: OnceLock<Mutex<Vec<PerfEntry>>> = OnceLock::new();

pub fn now_ms() -> f64 {
	ORIGIN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

pub fn time_origin() -> f64 {
	*TIME_ORIGIN_MS.get_or_init(|| {
		std::time::SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.map(|d| d.as_secs_f64() * 1000.0)
			.unwrap_or(0.0)
	})
}

fn entries() -> &'static Mutex<Vec<PerfEntry>> {
	ENTRIES.get_or_init(|| Mutex::new(Vec::new()))
}

fn entry_to_js(e: &PerfEntry) -> JsVal {
	JsVal::obj_from_pairs([
		("name", JsVal::Str(e.name.clone())),
		("entryType", JsVal::Str(e.entry_type.clone())),
		("startTime", JsVal::Number(e.start_time)),
		("duration", JsVal::Number(e.duration)),
	])
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"now" => Ok(JsVal::Number(now_ms())),
		"timeOrigin" => Ok(JsVal::Number(time_origin())),
		"mark" => {
			let name = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let e = PerfEntry {
				name,
				entry_type: "mark".to_owned(),
				start_time: now_ms(),
				duration: 0.0,
			};
			entries().lock().unwrap().push(e.clone());
			Ok(entry_to_js(&e))
		}
		"measure" => {
			let name = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let start_mark = args.get(1).map(JsVal::as_str_lossy);
			let end_mark = args.get(2).map(JsVal::as_str_lossy);
			let list = entries().lock().unwrap().clone();
			let start_t = start_mark
				.as_deref()
				.and_then(|m| list.iter().rev().find(|e| e.entry_type == "mark" && e.name == m))
				.map(|e| e.start_time)
				.unwrap_or(0.0);
			let end_t = end_mark
				.as_deref()
				.and_then(|m| list.iter().rev().find(|e| e.entry_type == "mark" && e.name == m))
				.map(|e| e.start_time)
				.unwrap_or_else(now_ms);
			let e = PerfEntry {
				name,
				entry_type: "measure".to_owned(),
				start_time: start_t,
				duration: (end_t - start_t).max(0.0),
			};
			entries().lock().unwrap().push(e.clone());
			Ok(entry_to_js(&e))
		}
		"getEntries" => {
			let list = entries().lock().unwrap();
			Ok(JsVal::Array(list.iter().map(entry_to_js).collect()))
		}
		"getEntriesByName" => {
			let name = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let list = entries().lock().unwrap();
			Ok(JsVal::Array(
				list.iter().filter(|e| e.name == name).map(entry_to_js).collect(),
			))
		}
		"getEntriesByType" => {
			let ty = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let list = entries().lock().unwrap();
			Ok(JsVal::Array(
				list.iter().filter(|e| e.entry_type == ty).map(entry_to_js).collect(),
			))
		}
		"clearMarks" => {
			let name = args.first().map(JsVal::as_str_lossy);
			let mut list = entries().lock().unwrap();
			list.retain(|e| e.entry_type != "mark" || name.as_deref().is_some_and(|n| e.name != n));
			Ok(JsVal::Undefined)
		}
		"clearMeasures" => {
			let name = args.first().map(JsVal::as_str_lossy);
			let mut list = entries().lock().unwrap();
			list.retain(|e| e.entry_type != "measure" || name.as_deref().is_some_and(|n| e.name != n));
			Ok(JsVal::Undefined)
		}
		other => Err(format!("TypeError: performance.{other} is not a function")),
	}
}
