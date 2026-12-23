//! `node:cluster` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"isPrimary" | "isMaster" => Ok(JsVal::Bool(true)),
		"isWorker" => Ok(JsVal::Bool(false)),
		"workers" => Ok(JsVal::Object(std::collections::BTreeMap::new())),
		other => Err(format!("TypeError: cluster.{other} is not yet supported")),
	}
}
