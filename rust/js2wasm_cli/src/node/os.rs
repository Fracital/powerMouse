//! `node:os` implementation reading real Linux `/proc` and POSIX system info.

use std::collections::BTreeMap;
use std::fs;

use crate::value::JsVal;

pub fn platform() -> &'static str {
	if cfg!(target_os = "linux") {
		"linux"
	} else if cfg!(target_os = "macos") {
		"darwin"
	} else if cfg!(target_os = "windows") {
		"win32"
	} else {
		std::env::consts::OS
	}
}

pub fn arch() -> &'static str {
	match std::env::consts::ARCH {
		"x86_64" => "x64",
		"aarch64" => "arm64",
		"x86" => "ia32",
		other => other,
	}
}

pub fn eol() -> &'static str {
	if cfg!(windows) { "\r\n" } else { "\n" }
}

pub fn homedir() -> String {
	std::env::var("HOME")
		.or_else(|_| std::env::var("USERPROFILE"))
		.unwrap_or_else(|_| "/".to_owned())
}

pub fn tmpdir() -> String {
	std::env::temp_dir().to_string_lossy().into_owned()
}

pub fn hostname() -> String {
	#[cfg(unix)]
	{
		let mut buf = [0u8; 256];
		let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
		if rc == 0 {
			let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
			let slice = &buf[..end];
			return match std::str::from_utf8(slice) {
				Ok(s) => s.to_owned(),
				Err(_) => String::from_utf8_lossy(slice).into_owned(),
			};
		}
	}
	std::env::var("COMPUTERNAME")
		.or_else(|_| std::env::var("HOSTNAME"))
		.unwrap_or_else(|_| "localhost".to_owned())
}

pub fn totalmem() -> u64 {
	if let Ok(content) = fs::read_to_string("/proc/meminfo") {
		for line in content.lines() {
			if let Some(rest) = line.strip_prefix("MemTotal:") {
				if let Some(kb) = rest.split_ascii_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
					return kb * 1024;
				}
			}
		}
	}
	0
}

pub fn freemem() -> u64 {
	if let Ok(content) = fs::read_to_string("/proc/meminfo") {
		for line in content.lines() {
			if let Some(rest) = line.strip_prefix("MemAvailable:") {
				if let Some(kb) = rest.split_ascii_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
					return kb * 1024;
				}
			}
		}
	}
	0
}

pub fn uptime() -> f64 {
	if let Ok(content) = fs::read_to_string("/proc/uptime") {
		if let Some(first) = content.split_ascii_whitespace().next() {
			if let Ok(v) = first.parse::<f64>() {
				return v;
			}
		}
	}
	0.0
}

pub fn loadavg() -> JsVal {
	if let Ok(content) = fs::read_to_string("/proc/loadavg") {
		let nums: Vec<JsVal> = content
			.split_ascii_whitespace()
			.take(3)
			.map(|s| JsVal::Number(s.parse::<f64>().unwrap_or(0.0)))
			.collect();
		if nums.len() == 3 {
			return JsVal::Array(nums);
		}
	}
	JsVal::Array(vec![JsVal::Number(0.0), JsVal::Number(0.0), JsVal::Number(0.0)])
}

pub fn cpus() -> JsVal {
	let mut model = "unknown".to_owned();
	let mut count = 0usize;
	if let Ok(content) = fs::read_to_string("/proc/cpuinfo") {
		for line in content.lines() {
			if let Some(rest) = line.strip_prefix("model name") {
				if let Some(val) = rest.split(':').nth(1) {
					model = val.trim().to_owned();
				}
			}
			if line.starts_with("processor") {
				count += 1;
			}
		}
	}
	if count == 0 {
		count = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
	}
	let mut list = Vec::with_capacity(count);
	for _ in 0..count {
		list.push(JsVal::obj_from_pairs([
			("model", JsVal::Str(model.clone())),
			("speed", JsVal::Number(0.0)),
		]));
	}
	JsVal::Array(list)
}

pub fn network_interfaces() -> JsVal {
	#[allow(unused_mut)]
	let mut out: BTreeMap<String, Vec<JsVal>> = BTreeMap::new();
	#[cfg(unix)]
	unsafe {
		let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
		if libc::getifaddrs(&mut addrs) == 0 && !addrs.is_null() {
			let mut cur = addrs;
			while !cur.is_null() {
				let ifa = &*cur;
				if !ifa.ifa_name.is_null() && !ifa.ifa_addr.is_null() {
					let name = std::ffi::CStr::from_ptr(ifa.ifa_name)
						.to_string_lossy()
						.into_owned();
					let family = (*ifa.ifa_addr).sa_family as i32;
					if family == libc::AF_INET {
						let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
						let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
						let internal = ip.is_loopback();
						out.entry(name).or_default().push(JsVal::obj_from_pairs([
							("address", JsVal::Str(ip.to_string())),
							("family", JsVal::Str("IPv4".to_owned())),
							("internal", JsVal::Bool(internal)),
						]));
					} else if family == libc::AF_INET6 {
						let sin6 = &*(ifa.ifa_addr as *const libc::sockaddr_in6);
						let ip = std::net::Ipv6Addr::from(sin6.sin6_addr.s6_addr);
						let internal = ip.is_loopback();
						out.entry(name).or_default().push(JsVal::obj_from_pairs([
							("address", JsVal::Str(ip.to_string())),
							("family", JsVal::Str("IPv6".to_owned())),
							("internal", JsVal::Bool(internal)),
						]));
					}
				}
				cur = ifa.ifa_next;
			}
			libc::freeifaddrs(addrs);
		}
	}
	let mut map = BTreeMap::new();
	for (k, v) in out {
		map.insert(k, JsVal::Array(v));
	}
	JsVal::Object(map)
}

pub fn user_info() -> JsVal {
	let username = std::env::var("USER")
		.or_else(|_| std::env::var("USERNAME"))
		.or_else(|_| std::env::var("LOGNAME"))
		.unwrap_or_else(|_| "unknown".to_owned());
	let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_owned());
	#[cfg(unix)]
	let (uid, gid) = unsafe { (libc::getuid() as f64, libc::getgid() as f64) };
	#[cfg(not(unix))]
	let (uid, gid) = (-1.0, -1.0);
	JsVal::obj_from_pairs([
		("uid", JsVal::Number(uid)),
		("gid", JsVal::Number(gid)),
		("username", JsVal::Str(username)),
		("homedir", JsVal::Str(homedir())),
		("shell", JsVal::Str(shell)),
	])
}

pub fn os_type() -> &'static str {
	if cfg!(target_os = "linux") {
		"Linux"
	} else if cfg!(target_os = "macos") {
		"Darwin"
	} else if cfg!(target_os = "windows") {
		"Windows_NT"
	} else {
		std::env::consts::OS
	}
}

pub fn release() -> String {
	if let Ok(v) = fs::read_to_string("/proc/sys/kernel/osrelease") {
		v.trim().to_owned()
	} else {
		"unknown".to_owned()
	}
}

pub fn machine() -> &'static str {
	std::env::consts::ARCH
}

pub fn constants() -> JsVal {
	#[cfg(unix)]
	let signals = JsVal::obj_from_pairs([
		("SIGHUP", JsVal::Number(libc::SIGHUP as f64)),
		("SIGINT", JsVal::Number(libc::SIGINT as f64)),
		("SIGQUIT", JsVal::Number(libc::SIGQUIT as f64)),
		("SIGILL", JsVal::Number(libc::SIGILL as f64)),
		("SIGABRT", JsVal::Number(libc::SIGABRT as f64)),
		("SIGKILL", JsVal::Number(libc::SIGKILL as f64)),
		("SIGSEGV", JsVal::Number(libc::SIGSEGV as f64)),
		("SIGTERM", JsVal::Number(libc::SIGTERM as f64)),
	]);
	#[cfg(not(unix))]
	let signals = JsVal::obj_from_pairs([
		("SIGHUP", JsVal::Number(1.0)),
		("SIGINT", JsVal::Number(libc::SIGINT as f64)),
		("SIGQUIT", JsVal::Number(3.0)),
		("SIGILL", JsVal::Number(libc::SIGILL as f64)),
		("SIGABRT", JsVal::Number(libc::SIGABRT as f64)),
		("SIGKILL", JsVal::Number(9.0)),
		("SIGSEGV", JsVal::Number(libc::SIGSEGV as f64)),
		("SIGTERM", JsVal::Number(libc::SIGTERM as f64)),
	]);
	let errno = JsVal::obj_from_pairs([
		("EPERM", JsVal::Number(libc::EPERM as f64)),
		("ENOENT", JsVal::Number(libc::ENOENT as f64)),
		("EIO", JsVal::Number(libc::EIO as f64)),
		("EBADF", JsVal::Number(libc::EBADF as f64)),
		("EACCES", JsVal::Number(libc::EACCES as f64)),
		("EEXIST", JsVal::Number(libc::EEXIST as f64)),
		("EINVAL", JsVal::Number(libc::EINVAL as f64)),
	]);
	JsVal::obj_from_pairs([("signals", signals), ("errno", errno)])
}

pub fn call(method: &str, _args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"constants" => Ok(constants()),
		"machine" => Ok(JsVal::Str(machine().to_owned())),
		"platform" => Ok(JsVal::Str(platform().to_owned())),
		"arch" => Ok(JsVal::Str(arch().to_owned())),
		"homedir" => Ok(JsVal::Str(homedir())),
		"tmpdir" => Ok(JsVal::Str(tmpdir())),
		"hostname" => Ok(JsVal::Str(hostname())),
		"totalmem" => Ok(JsVal::Number(totalmem() as f64)),
		"freemem" => Ok(JsVal::Number(freemem() as f64)),
		"uptime" => Ok(JsVal::Number(uptime())),
		"loadavg" => Ok(loadavg()),
		"cpus" => Ok(cpus()),
		"networkInterfaces" => Ok(network_interfaces()),
		"userInfo" => Ok(user_info()),
		"endianness" => Ok(JsVal::Str(if cfg!(target_endian = "little") { "LE" } else { "BE" }.to_owned())),
		"type" => Ok(JsVal::Str(os_type().to_owned())),
		"release" => Ok(JsVal::Str(release())),
		"EOL" => Ok(JsVal::Str(eol().to_owned())),
		"devNull" => Ok(JsVal::Str("/dev/null".to_owned())),
		other => Err(super::method_not_a_function("os", other)),
	}
}
