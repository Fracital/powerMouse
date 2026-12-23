//! `node:repl` module surface.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"builtinModules" => crate::node::module_mod::call("builtinModules", &[]),
		"REPL_MODE_SLOPPY" => Ok(JsVal::Number(0.0)),
		"REPL_MODE_STRICT" => Ok(JsVal::Number(1.0)),
		other => Err(format!("TypeError: repl.{other} is not yet supported")),
	}
}
