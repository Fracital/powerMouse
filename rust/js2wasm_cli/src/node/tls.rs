//! `node:tls` module constants and status.

use crate::value::JsVal;

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"DEFAULT_ECDH_CURVE" => Ok(JsVal::Str("auto".to_owned())),
		"DEFAULT_MIN_VERSION" => Ok(JsVal::Str("TLSv1.2".to_owned())),
		"DEFAULT_MAX_VERSION" => Ok(JsVal::Str("TLSv1.3".to_owned())),
		"rootCertificates" => Ok(JsVal::Array(Vec::new())),
		other => {
			let mut msg = String::with_capacity(64 + other.len());
			msg.push_str("Error: tls.");
			msg.push_str(other);
			msg.push_str(" requires a TLS backend (not linked in offline build)");
			Err(msg)
		}
	}
}
