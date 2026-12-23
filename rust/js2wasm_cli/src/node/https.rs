//! `node:https` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	Err(format!(
		"Error: https.{method} requires a TLS backend (not linked in offline build)"
	))
}
