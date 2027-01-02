//! `node:https` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	let mut msg = String::with_capacity(method.len() + 67);
	msg.push_str("Error: https.");
	msg.push_str(method);
	msg.push_str(" requires a TLS backend (not linked in offline build)");
	Err(msg)
}
