//! `node:dgram` implementation backed by real `std::net::UdpSocket`.

use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

#[derive(Default)]
struct SocketStore {
	next_id: u64,
	sockets: HashMap<u64, UdpSocket>,
}

static STORE: OnceLock<Mutex<SocketStore>> = OnceLock::new();

fn store() -> &'static Mutex<SocketStore> {
	STORE.get_or_init(|| Mutex::new(SocketStore::default()))
}

fn dgram_err_target(op: &str, target: &str, e: &std::io::Error) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(16 + op.len() + target.len() + 32);
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push(' ');
	msg.push_str(target);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

fn dgram_err(op: &str, e: &std::io::Error) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(9 + op.len() + 32);
	msg.push_str("Error: ");
	msg.push_str(op);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

pub fn bind(addr: &str) -> Result<JsVal, String> {
	let sock = UdpSocket::bind(addr).map_err(|e| dgram_err_target("dgram bind", addr, &e))?;
	let local = sock.local_addr().map_err(|e| dgram_err("local_addr", &e))?;
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.sockets.insert(id, sock);
	Ok(JsVal::obj_from_pairs([
		("id", JsVal::Number(id as f64)),
		("address", JsVal::Str(local.ip().to_string())),
		("port", JsVal::Number(local.port() as f64)),
		("family", JsVal::Str(if local.is_ipv4() { "IPv4" } else { "IPv6" }.to_owned())),
	]))
}

fn invalid_udp_socket(id: u64) -> String {
	let mut msg = String::with_capacity(46);
	msg.push_str("Error: invalid UDP socket ");
	let mut v = id;
	if v == 0 {
		msg.push('0');
	} else {
		let mut buf = [0u8; 20];
		let mut i = 20usize;
		while v > 0 {
			i -= 1;
			buf[i] = b'0' + (v % 10) as u8;
			v /= 10;
		}
		// SAFETY: buf[i..20] contains only ASCII digits.
		msg.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
	}
	msg
}

pub fn send_to(id: u64, msg: &[u8], target: &str) -> Result<usize, String> {
	let s = store().lock().unwrap();
	let sock = s
		.sockets
		.get(&id)
		.ok_or_else(|| invalid_udp_socket(id))?;
	sock.send_to(msg, target)
		.map_err(|e| dgram_err_target("dgram send_to", target, &e))
}

pub fn recv_from(id: u64, max_len: usize) -> Result<JsVal, String> {
	let s = store().lock().unwrap();
	let sock = s
		.sockets
		.get(&id)
		.ok_or_else(|| invalid_udp_socket(id))?;
	let mut buf = vec![0u8; max_len.max(1)];
	let (n, peer) = sock
		.recv_from(&mut buf)
		.map_err(|e| dgram_err("dgram recv_from", &e))?;
	buf.truncate(n);
	Ok(JsVal::obj_from_pairs([
		("data", JsVal::Bytes(buf)),
		("address", JsVal::Str(peer.ip().to_string())),
		("port", JsVal::Number(peer.port() as f64)),
	]))
}

pub fn close(id: u64) {
	store().lock().unwrap().sockets.remove(&id);
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"bind" => {
			let addr = args
				.first()
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| "127.0.0.1:0".to_owned());
			bind(&addr)
		}
		"send" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let msg = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let target = args.get(2).map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Number(send_to(id, &msg, &target)? as f64))
		}
		"recv" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let len = args.get(1).map(|v| v.as_i64().max(1) as usize).unwrap_or(4096);
			recv_from(id, len)
		}
		"close" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			close(id);
			Ok(JsVal::Undefined)
		}
		other => Err(super::method_not_a_function("dgram", other)),
	}
}
