//! `node:timers` implementation.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::value::JsVal;

#[derive(Debug, Clone)]
pub struct TimerEntry {
	pub id: u64,
	pub fire_at: Instant,
	pub interval: Option<Duration>,
	pub code: String,
}

static TIMERS: OnceLock<Mutex<(u64, BTreeMap<u64, TimerEntry>)>> = OnceLock::new();

fn timers() -> &'static Mutex<(u64, BTreeMap<u64, TimerEntry>)> {
	TIMERS.get_or_init(|| Mutex::new((1, BTreeMap::new())))
}

pub fn set_timeout(delay_ms: u64, code: String) -> u64 {
	let mut guard = timers().lock().unwrap();
	let id = guard.0;
	guard.0 += 1;
	guard.1.insert(
		id,
		TimerEntry {
			id,
			fire_at: Instant::now() + Duration::from_millis(delay_ms),
			interval: None,
			code,
		},
	);
	id
}

pub fn set_interval(interval_ms: u64, code: String) -> u64 {
	let mut guard = timers().lock().unwrap();
	let id = guard.0;
	guard.0 += 1;
	let dur = Duration::from_millis(interval_ms.max(1));
	guard.1.insert(
		id,
		TimerEntry {
			id,
			fire_at: Instant::now() + dur,
			interval: Some(dur),
			code,
		},
	);
	id
}

pub fn clear_timer(id: u64) -> bool {
	let mut guard = timers().lock().unwrap();
	guard.1.remove(&id).is_some()
}

pub fn pending_count() -> usize {
	timers().lock().unwrap().1.len()
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"setTimeout" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let delay = args.get(1).map(|v| v.as_i64().max(0) as u64).unwrap_or(0);
			Ok(JsVal::Number(set_timeout(delay, code) as f64))
		}
		"setInterval" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let delay = args.get(1).map(|v| v.as_i64().max(1) as u64).unwrap_or(1);
			Ok(JsVal::Number(set_interval(delay, code) as f64))
		}
		"setImmediate" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Number(set_timeout(0, code) as f64))
		}
		"clearTimeout" | "clearInterval" | "clearImmediate" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			Ok(JsVal::Bool(clear_timer(id)))
		}
		"sleepSync" => {
			let ms = args.first().map(|v| v.as_i64().max(0) as u64).unwrap_or(0);
			std::thread::sleep(Duration::from_millis(ms));
			Ok(JsVal::Undefined)
		}
		other => Err(format!("TypeError: timers.{other} is not a function")),
	}
}
