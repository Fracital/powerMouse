//! `node:events` implementation: full `EventEmitter` semantics including
//! `on`, `once`, `prependListener`, `off`/`removeListener`, `removeAllListeners`,
//! `emit` (with Node's unhandled `error` event throw), `listeners`, `listenerCount`,
//! `eventNames`, `setMaxListeners`, `getMaxListeners`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

#[derive(Clone)]
struct Listener {
	id: u64,
	once: bool,
}

#[derive(Default)]
struct EmitterStore {
	next_id: u64,
	emitters: HashMap<u64, HashMap<String, Vec<Listener>>>,
	max_listeners: HashMap<u64, usize>,
}

static STORE: OnceLock<Mutex<EmitterStore>> = OnceLock::new();

fn store() -> &'static Mutex<EmitterStore> {
	STORE.get_or_init(|| Mutex::new(EmitterStore::default()))
}

pub fn create_emitter() -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.emitters.insert(id, HashMap::new());
	s.max_listeners.insert(id, 10);
	id
}

pub fn add_listener(id: u64, event: &str, listener_id: u64, once: bool) {
	let mut s = store().lock().unwrap();
	s.emitters
		.entry(id)
		.or_default()
		.entry(event.to_owned())
		.or_default()
		.push(Listener { id: listener_id, once });
}

pub fn prepend_listener(id: u64, event: &str, listener_id: u64, once: bool) {
	let mut s = store().lock().unwrap();
	s.emitters
		.entry(id)
		.or_default()
		.entry(event.to_owned())
		.or_default()
		.insert(0, Listener { id: listener_id, once });
}

pub fn remove_listener(id: u64, event: &str, listener_id: u64) -> bool {
	let mut s = store().lock().unwrap();
	if let Some(list) = s.emitters.get_mut(&id).and_then(|m| m.get_mut(event)) {
		if let Some(pos) = list.iter().position(|l| l.id == listener_id) {
			list.remove(pos);
			return true;
		}
	}
	false
}

/// Emit an event, consuming `once` listeners, returning listener IDs fired.
/// Throws `Error: Unhandled 'error' event` when emitting `"error"` with no listeners.
pub fn emit(id: u64, event: &str, arg: Option<&JsVal>) -> Result<Vec<u64>, String> {
	let fired = {
		let mut s = store().lock().unwrap();
		let Some(list) = s.emitters.get_mut(&id).and_then(|m| m.get_mut(event)) else {
			if event == "error" {
				let msg = arg.map(JsVal::as_str_lossy).unwrap_or_else(|| "Unspecified error".to_owned());
				let mut err = String::with_capacity(33 + msg.len());
				err.push_str("Error: Unhandled 'error' event (");
				err.push_str(&msg);
				err.push(')');
				return Err(err);
			}
			return Ok(Vec::new());
		};
		if list.is_empty() {
			if event == "error" {
				let msg = arg.map(JsVal::as_str_lossy).unwrap_or_else(|| "Unspecified error".to_owned());
				let mut err = String::with_capacity(33 + msg.len());
				err.push_str("Error: Unhandled 'error' event (");
				err.push_str(&msg);
				err.push(')');
				return Err(err);
			}
			return Ok(Vec::new());
		}
		let ids: Vec<u64> = list.iter().map(|l| l.id).collect();
		list.retain(|l| !l.once);
		ids
	};
	Ok(fired)
}

pub fn listeners(id: u64, event: &str) -> Vec<u64> {
	let s = store().lock().unwrap();
	s.emitters
		.get(&id)
		.and_then(|m| m.get(event))
		.map(|v| v.iter().map(|l| l.id).collect())
		.unwrap_or_default()
}

pub fn listener_count(id: u64, event: &str) -> usize {
	let s = store().lock().unwrap();
	s.emitters
		.get(&id)
		.and_then(|m| m.get(event))
		.map(Vec::len)
		.unwrap_or(0)
}

pub fn event_names(id: u64) -> Vec<String> {
	let s = store().lock().unwrap();
	s.emitters
		.get(&id)
		.map(|m| m.iter().filter(|(_, v)| !v.is_empty()).map(|(k, _)| k.clone()).collect())
		.unwrap_or_default()
}

pub fn remove_all_listeners(id: u64, event: Option<&str>) {
	let mut s = store().lock().unwrap();
	if let Some(m) = s.emitters.get_mut(&id) {
		if let Some(ev) = event {
			m.remove(ev);
		} else {
			m.clear();
		}
	}
}

pub fn set_max_listeners(id: u64, n: usize) {
	store().lock().unwrap().max_listeners.insert(id, n);
}

pub fn get_max_listeners(id: u64) -> usize {
	store().lock().unwrap().max_listeners.get(&id).copied().unwrap_or(10)
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"create" => Ok(JsVal::Number(create_emitter() as f64)),
		"on" | "addListener" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let lid = args.get(2).map(JsVal::as_i64).unwrap_or(0) as u64;
			add_listener(id, &ev, lid, false);
			Ok(JsVal::Undefined)
		}
		"once" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let lid = args.get(2).map(JsVal::as_i64).unwrap_or(0) as u64;
			add_listener(id, &ev, lid, true);
			Ok(JsVal::Undefined)
		}
		"prependListener" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let lid = args.get(2).map(JsVal::as_i64).unwrap_or(0) as u64;
			prepend_listener(id, &ev, lid, false);
			Ok(JsVal::Undefined)
		}
		"off" | "removeListener" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let lid = args.get(2).map(JsVal::as_i64).unwrap_or(0) as u64;
			Ok(JsVal::Bool(remove_listener(id, &ev, lid)))
		}
		"emit" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let fired = emit(id, &ev, args.get(2))?;
			Ok(JsVal::Bool(!fired.is_empty()))
		}
		"listeners" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Array(
				listeners(id, &ev).into_iter().map(|n| JsVal::Number(n as f64)).collect(),
			))
		}
		"listenerCount" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Number(listener_count(id, &ev) as f64))
		}
		"eventNames" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			Ok(JsVal::Array(
				event_names(id).into_iter().map(JsVal::Str).collect(),
			))
		}
		"removeAllListeners" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let ev = args.get(1).map(JsVal::as_str_lossy);
			remove_all_listeners(id, ev.as_deref());
			Ok(JsVal::Undefined)
		}
		"setMaxListeners" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let n = args.get(1).map(|v| v.as_i64().max(0) as usize).unwrap_or(10);
			set_max_listeners(id, n);
			Ok(JsVal::Undefined)
		}
		"getMaxListeners" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			Ok(JsVal::Number(get_max_listeners(id) as f64))
		}
		"defaultMaxListeners" => Ok(JsVal::Number(10.0)),
		other => Err(super::method_not_a_function("events", other)),
	}
}
