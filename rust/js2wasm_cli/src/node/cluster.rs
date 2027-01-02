//! `node:cluster` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"isPrimary" | "isMaster" => Ok(JsVal::Bool(true)),
		"isWorker" => Ok(JsVal::Bool(false)),
		"workers" => Ok(JsVal::Object(std::collections::BTreeMap::new())),
		other => {
			let mut msg = String::with_capacity(40 + other.len());
			msg.push_str("TypeError: cluster.");
			msg.push_str(other);
			msg.push_str(" is not yet supported");
			Err(msg)
		}
	}
}
