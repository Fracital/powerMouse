//! `node:dns` implementation backed by real OS `std::net::ToSocketAddrs`.

use std::net::ToSocketAddrs;

use crate::value::JsVal;

fn dns_err(prefix: &str, hostname: &str, e: std::io::Error) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(prefix.len() + hostname.len() + 2 + 64);
	msg.push_str(prefix);
	msg.push_str(hostname);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

pub fn lookup(hostname: &str) -> Result<JsVal, String> {
	let addrs: Vec<_> = (hostname, 0u16)
		.to_socket_addrs()
		.map_err(|e| dns_err("Error: getaddrinfo ENOTFOUND ", hostname, e))?
		.collect();
	let first = addrs
		.first()
		.ok_or_else(|| {
			let mut msg = String::with_capacity(29 + hostname.len());
			msg.push_str("Error: getaddrinfo ENOTFOUND ");
			msg.push_str(hostname);
			msg
		})?;
	let family = if first.is_ipv4() { 4.0 } else { 6.0 };
	Ok(JsVal::obj_from_pairs([
		("address", JsVal::Str(first.ip().to_string())),
		("family", JsVal::Number(family)),
	]))
}

pub fn resolve_all(hostname: &str, ipv4_only: bool, ipv6_only: bool) -> Result<JsVal, String> {
	let addrs: Vec<_> = (hostname, 0u16)
		.to_socket_addrs()
		.map_err(|e| dns_err("Error: queryA ENOTFOUND ", hostname, e))?
		.filter(|a| (!ipv4_only || a.is_ipv4()) && (!ipv6_only || a.is_ipv6()))
		.map(|a| JsVal::Str(a.ip().to_string()))
		.collect();
	Ok(JsVal::Array(addrs))
}

pub fn get_servers() -> JsVal {
	let mut servers = Vec::new();
	if let Ok(resolv) = std::fs::read_to_string("/etc/resolv.conf") {
		for line in resolv.lines() {
			if let Some(rest) = line.strip_prefix("nameserver") {
				let ip = rest.trim();
				if !ip.is_empty() {
					servers.push(JsVal::Str(ip.to_owned()));
				}
			}
		}
	}
	JsVal::Array(servers)
}

pub fn reverse(ip_str: &str) -> Result<JsVal, String> {
	let ip: std::net::IpAddr = ip_str.parse().map_err(|_| {
		let mut msg = String::with_capacity(31 + ip_str.len());
		msg.push_str("TypeError: Invalid IP address: ");
		msg.push_str(ip_str);
		msg
	})?;
	#[cfg(unix)]
	{
		let mut host = [0u8; 1025];
		let rc = match ip {
			std::net::IpAddr::V4(v4) => {
				let mut sin: libc::sockaddr_in = unsafe { std::mem::zeroed() };
				sin.sin_family = libc::AF_INET as libc::sa_family_t;
				sin.sin_port = 0;
				sin.sin_addr = libc::in_addr {
					s_addr: u32::from_ne_bytes(v4.octets()),
				};
				unsafe {
					libc::getnameinfo(
						&sin as *const libc::sockaddr_in as *const libc::sockaddr,
						std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
						host.as_mut_ptr() as *mut libc::c_char,
						host.len() as libc::socklen_t,
						std::ptr::null_mut(),
						0,
						0,
					)
				}
			}
			std::net::IpAddr::V6(v6) => {
				let mut sin6: libc::sockaddr_in6 = unsafe { std::mem::zeroed() };
				sin6.sin6_family = libc::AF_INET6 as libc::sa_family_t;
				sin6.sin6_port = 0;
				sin6.sin6_flowinfo = 0;
				sin6.sin6_addr = libc::in6_addr {
					s6_addr: v6.octets(),
				};
				sin6.sin6_scope_id = 0;
				unsafe {
					libc::getnameinfo(
						&sin6 as *const libc::sockaddr_in6 as *const libc::sockaddr,
						std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
						host.as_mut_ptr() as *mut libc::c_char,
						host.len() as libc::socklen_t,
						std::ptr::null_mut(),
						0,
						0,
					)
				}
			}
		};
		if rc != 0 {
			let mut msg = String::with_capacity(31 + ip_str.len());
			msg.push_str("Error: getHostByAddr ENOTFOUND ");
			msg.push_str(ip_str);
			return Err(msg);
		}
		let end = host.iter().position(|&b| b == 0).unwrap_or(host.len());
		let slice = &host[..end];
		let name = match std::str::from_utf8(slice) {
			Ok(s) => s.to_owned(),
			Err(_) => String::from_utf8_lossy(slice).into_owned(),
		};
		Ok(JsVal::Array(vec![JsVal::Str(name)]))
	}
	#[cfg(not(unix))]
	{
		let _ = ip;
		let mut msg = String::with_capacity(31 + ip_str.len());
		msg.push_str("Error: getHostByAddr ENOTFOUND ");
		msg.push_str(ip_str);
		Err(msg)
	}
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	let host = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
	match method {
		"lookup" => lookup(&host),
		"resolve" => resolve_all(&host, false, false),
		"resolve4" => resolve_all(&host, true, false),
		"resolve6" => resolve_all(&host, false, true),
		"reverse" => reverse(&host),
		"getServers" => Ok(get_servers()),
		other => Err(super::method_not_a_function("dns", other)),
	}
}
