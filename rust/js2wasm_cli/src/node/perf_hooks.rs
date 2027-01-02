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
			let js = entry_to_js(&e);
			entries().lock().unwrap().push(e);
			Ok(js)
		}
		"measure" => {
			let name = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let start_mark = args.get(1).map(JsVal::borrow_str);
			let end_mark = args.get(2).map(JsVal::borrow_str);
			let sm = start_mark.as_deref();
			let em = end_mark.as_deref();
			let mut list = entries().lock().unwrap();
			let mut start_opt: Option<f64> = None;
			let mut end_opt: Option<f64> = None;
			if sm.is_some() || em.is_some() {
				for e in list.iter().rev() {
					if e.entry_type != "mark" {
						continue;
					}
					if start_opt.is_none() && sm == Some(e.name.as_str()) {
						start_opt = Some(e.start_time);
					}
					if end_opt.is_none() && em == Some(e.name.as_str()) {
						end_opt = Some(e.start_time);
					}
					if (sm.is_none() || start_opt.is_some()) && (em.is_none() || end_opt.is_some()) {
						break;
					}
				}
			}
			let start_t = start_opt.unwrap_or(0.0);
			let end_t = end_opt.unwrap_or_else(now_ms);
			let e = PerfEntry {
				name,
				entry_type: "measure".to_owned(),
				start_time: start_t,
				duration: (end_t - start_t).max(0.0),
			};
			let js = entry_to_js(&e);
			list.push(e);
			Ok(js)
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
		other => Err(super::method_not_a_function("performance", other)),
	}
}
