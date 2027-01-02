//! `node:async_hooks` implementation.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"executionAsyncId" => Ok(JsVal::Number(1.0)),
		"triggerAsyncId" => Ok(JsVal::Number(0.0)),
		other => Err(super::method_not_a_function("async_hooks", other)),
	}
}
