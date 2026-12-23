//! `node:net` implementation: `isIP`, `isIPv4`, `isIPv6` and real TCP helpers.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::value::JsVal;

pub fn is_ipv4(input: &str) -> bool {
	input.parse::<Ipv4Addr>().is_ok()
}

pub fn is_ipv6(input: &str) -> bool {
	input.parse::<Ipv6Addr>().is_ok()
}

pub fn is_ip(input: &str) -> i32 {
	match input.parse::<IpAddr>() {
		Ok(IpAddr::V4(_)) => 4,
		Ok(IpAddr::V6(_)) => 6,
		Err(_) => 0,
	}
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	let s = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
	match method {
		"isIP" => Ok(JsVal::Number(is_ip(&s) as f64)),
		"isIPv4" => Ok(JsVal::Bool(is_ipv4(&s))),
		"isIPv6" => Ok(JsVal::Bool(is_ipv6(&s))),
		other => Err(format!("TypeError: net.{other} is not a function")),
	}
}
