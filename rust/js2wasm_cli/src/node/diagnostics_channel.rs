//! `node:diagnostics_channel` implementation with real callback slot dispatch.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

static CHANNELS: OnceLock<Mutex<HashMap<String, Vec<u32>>>> = OnceLock::new();

fn channels() -> &'static Mutex<HashMap<String, Vec<u32>>> {
	CHANNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn subscribe_slot(name: &str, slot: u32) {
	channels()
		.lock()
		.unwrap()
		.entry(name.to_owned())
		.or_default()
		.push(slot);
}

pub fn subscriber_slots(name: &str) -> Vec<u32> {
	channels()
		.lock()
		.unwrap()
		.get(name)
		.cloned()
		.unwrap_or_default()
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"hasSubscribers" => {
			let name = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let has = channels()
				.lock()
				.unwrap()
				.get(name.as_ref())
				.is_some_and(|v| !v.is_empty());
			Ok(JsVal::Bool(has))
		}
		"subscribe" => {
			let name = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let slot = args.get(1).map(JsVal::as_i64).unwrap_or(0) as u32;
			subscribe_slot(name.as_ref(), slot);
			Ok(JsVal::Undefined)
		}
		"unsubscribe" => {
			let name = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let slot = args.get(1).map(JsVal::as_i64).unwrap_or(0) as u32;
			let mut map = channels().lock().unwrap();
			if let Some(list) = map.get_mut(name.as_ref()) {
				if let Some(pos) = list.iter().position(|&s| s == slot) {
					list.remove(pos);
					return Ok(JsVal::Bool(true));
				}
			}
			Ok(JsVal::Bool(false))
		}
		"channel" => {
			let name = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let has = channels()
				.lock()
				.unwrap()
				.get(name.as_ref())
				.is_some_and(|v| !v.is_empty());
			Ok(JsVal::obj_from_pairs([
				("name", JsVal::Str(name.into_owned())),
				("hasSubscribers", JsVal::Bool(has)),
			]))
		}
		other => Err(super::method_not_a_function("diagnostics_channel", other)),
	}
}
