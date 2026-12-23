//! `node:inspector` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"url" => Ok(JsVal::Undefined),
		"close" => Ok(JsVal::Undefined),
		"waitForDebugger" => Ok(JsVal::Undefined),
		other => Err(format!("TypeError: inspector.{other} is not yet supported")),
	}
}
