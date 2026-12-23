//! `node:async_hooks` implementation.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"executionAsyncId" => Ok(JsVal::Number(1.0)),
		"triggerAsyncId" => Ok(JsVal::Number(0.0)),
		other => Err(format!("TypeError: async_hooks.{other} is not a function")),
	}
}
