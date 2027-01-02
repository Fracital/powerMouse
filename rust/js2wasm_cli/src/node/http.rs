//! `node:http` implementation: `METHODS`, `STATUS_CODES`, chunked transfer
//! decoding, and real HTTP/1.1 client via `TcpStream`.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use crate::value::JsVal;

pub const METHODS: &[&str] = &[
	"ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LINK", "LOCK",
	"M-SEARCH", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS",
	"PATCH", "POST", "PROPFIND", "PROPPATCH", "PURGE", "PUT", "REBIND", "REPORT", "SEARCH",
	"SOURCE", "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE",
];

pub fn status_codes() -> JsVal {
	let mut m = BTreeMap::new();
	for (code, msg) in [
		("100", "Continue"),
		("101", "Switching Protocols"),
		("200", "OK"),
		("201", "Created"),
		("202", "Accepted"),
		("204", "No Content"),
		("301", "Moved Permanently"),
		("302", "Found"),
		("304", "Not Modified"),
		("400", "Bad Request"),
		("401", "Unauthorized"),
		("403", "Forbidden"),
		("404", "Not Found"),
		("405", "Method Not Allowed"),
		("408", "Request Timeout"),
		("409", "Conflict"),
		("429", "Too Many Requests"),
		("500", "Internal Server Error"),
		("502", "Bad Gateway"),
		("503", "Service Unavailable"),
		("504", "Gateway Timeout"),
	] {
		m.insert(code.to_owned(), JsVal::Str(msg.to_owned()));
	}
	JsVal::Object(m)
}

#[inline]
fn find_crlf(bytes: &[u8]) -> Option<usize> {
	let mut start = 0;
	while start + 2 <= bytes.len() {
		let Some(rel) = bytes[start..].iter().position(|&b| b == b'\r') else {
			break;
		};
		let pos = start + rel;
		if pos + 1 < bytes.len() && bytes[pos + 1] == b'\n' {
			return Some(pos);
		}
		start = pos + 1;
	}
	None
}

#[inline]
fn find_header_end(bytes: &[u8]) -> Option<usize> {
	let mut start = 0;
	while start + 4 <= bytes.len() {
		let Some(rel) = bytes[start..].iter().position(|&b| b == b'\r') else {
			break;
		};
		let pos = start + rel;
		if pos + 4 > bytes.len() {
			break;
		}
		if &bytes[pos..pos + 4] == b"\r\n\r\n" {
			return Some(pos);
		}
		start = pos + 1;
	}
	None
}

#[inline]
fn parse_chunk_hex(line: &[u8]) -> Option<usize> {
	let mut s = match line.iter().position(|&b| b == b';') {
		Some(idx) => &line[..idx],
		None => line,
	};
	while let Some((&b, rest)) = s.split_first() {
		if b.is_ascii_whitespace() {
			s = rest;
		} else {
			break;
		}
	}
	while let Some((&b, rest)) = s.split_last() {
		if b.is_ascii_whitespace() {
			s = rest;
		} else {
			break;
		}
	}
	if s.is_empty() {
		return None;
	}
	let mut val: usize = 0;
	for &b in s {
		let digit = match b {
			b'0'..=b'9' => (b - b'0') as usize,
			b'a'..=b'f' => (b - b'a' + 10) as usize,
			b'A'..=b'F' => (b - b'A' + 10) as usize,
			_ => return None,
		};
		val = val.checked_mul(16)?.checked_add(digit)?;
	}
	Some(val)
}

/// Decode HTTP/1.1 `Transfer-Encoding: chunked` body.
pub fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
	let mut out = Vec::with_capacity(input.len());
	while let Some(pos) = find_crlf(input) {
		let Some(chunk_len) = parse_chunk_hex(&input[..pos]) else {
			break;
		};
		if chunk_len == 0 {
			break;
		}
		let start = pos + 2;
		let Some(end) = start.checked_add(chunk_len) else {
			break;
		};
		if end > input.len() {
			out.extend_from_slice(&input[start..]);
			break;
		}
		out.extend_from_slice(&input[start..end]);
		input = &input[end..];
		if input.starts_with(b"\r\n") {
			input = &input[2..];
		}
	}
	out
}

fn push_u16_dec(out: &mut String, mut v: u16) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 5];
	let mut i = 5usize;
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..5] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..5]) });
}

fn push_usize_dec(out: &mut String, mut v: usize) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
}

fn err_prefixed(prefix: &str, e: impl std::fmt::Display) -> String {
	let es = e.to_string();
	let mut msg = String::with_capacity(prefix.len() + es.len());
	msg.push_str(prefix);
	msg.push_str(&es);
	msg
}

fn err_listen(bind_addr: &str, e: &std::io::Error) -> String {
	let es = e.to_string();
	let mut msg = String::with_capacity(16 + bind_addr.len() + es.len());
	msg.push_str("Error: listen ");
	msg.push_str(bind_addr);
	msg.push_str(": ");
	msg.push_str(&es);
	msg
}

pub fn http_request_sync(method: &str, url_str: &str) -> Result<JsVal, String> {
	let parsed = crate::node::url::parse_url(url_str, None)?;
	let (host, port, pathname, search) = match parsed {
		JsVal::Object(mut m) => (
			m.remove("hostname").map(|v| v.as_str_lossy()).unwrap_or_default(),
			m.remove("port").map(|v| v.as_str_lossy()).unwrap_or_default(),
			m.remove("pathname").map(|v| v.as_str_lossy()).unwrap_or_default(),
			m.remove("search").map(|v| v.as_str_lossy()).unwrap_or_default(),
		),
		_ => (String::new(), String::new(), String::new(), String::new()),
	};
	let port_num: u16 = if port.is_empty() { 80 } else { port.parse().unwrap_or(80) };
	let mut stream = TcpStream::connect((host.as_str(), port_num)).map_err(|e| {
		let es = e.to_string();
		let mut msg = String::with_capacity(23 + host.len() + es.len());
		msg.push_str("Error: connect ");
		msg.push_str(&host);
		msg.push(':');
		push_u16_dec(&mut msg, port_num);
		msg.push_str(": ");
		msg.push_str(&es);
		msg
	})?;
	let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
	let mut req = String::with_capacity(64 + method.len() + pathname.len() + search.len() + host.len());
	req.push_str(method);
	req.push(' ');
	req.push_str(&pathname);
	req.push_str(&search);
	req.push_str(" HTTP/1.1\r\nHost: ");
	req.push_str(&host);
	req.push_str("\r\nConnection: close\r\nUser-Agent: js2wasm\r\n\r\n");
	stream
		.write_all(req.as_bytes())
		.map_err(|e| err_prefixed("Error: write request: ", e))?;
	let mut raw = Vec::new();
	stream
		.read_to_end(&mut raw)
		.map_err(|e| err_prefixed("Error: read response: ", e))?;
	let split = find_header_end(&raw).unwrap_or(raw.len());
	let head = match std::str::from_utf8(&raw[..split]) {
		Ok(s) => std::borrow::Cow::Borrowed(s),
		Err(_) => String::from_utf8_lossy(&raw[..split]),
	};
	let raw_body = if split + 4 <= raw.len() { &raw[split + 4..] } else { &[] };
	let status_code = head
		.lines()
		.next()
		.and_then(|l| l.split_whitespace().nth(1))
		.and_then(|s| s.parse::<f64>().ok())
		.unwrap_or(0.0);
	let mut headers = BTreeMap::new();
	let mut is_chunked = false;
	for line in head.lines().skip(1) {
		if let Some((k, v)) = line.split_once(':') {
			let lk = k.trim().to_ascii_lowercase();
			let lv = v.trim().to_owned();
			if lk == "transfer-encoding" && contains_chunked_ci(&lv) {
				is_chunked = true;
			}
			headers.insert(lk, JsVal::Str(lv));
		}
	}
	let body_bytes = if is_chunked {
		decode_chunked(raw_body)
	} else {
		raw_body.to_vec()
	};
	let body = match String::from_utf8(body_bytes) {
		Ok(s) => s,
		Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
	};
	Ok(JsVal::obj_from_pairs([
		("statusCode", JsVal::Number(status_code)),
		("headers", JsVal::Object(headers)),
		("body", JsVal::Str(body)),
	]))
}

#[inline]
fn contains_chunked_ci(s: &str) -> bool {
	let b = s.as_bytes();
	if b.len() < 7 {
		return false;
	}
	b.windows(7).any(|w| {
		(w[0] | 32) == b'c'
			&& (w[1] | 32) == b'h'
			&& (w[2] | 32) == b'u'
			&& (w[3] | 32) == b'n'
			&& (w[4] | 32) == b'k'
			&& (w[5] | 32) == b'e'
			&& (w[6] | 32) == b'd'
	})
}

/// Bind a real loopback `TcpListener`, accept one HTTP/1.1 request, invoke
/// `handler(method, path)` to build the response body, and send `HTTP/1.1 200 OK`.
pub fn serve_once<F>(bind_addr: &str, handler: F) -> Result<String, String>
where
	F: FnOnce(&str, &str) -> (u16, String),
{
	let listener = TcpListener::bind(bind_addr).map_err(|e| err_listen(bind_addr, &e))?;
	let local = listener
		.local_addr()
		.map_err(|e| err_prefixed("Error: local_addr: ", e))?;
	let addr = local.to_string();
	let (mut stream, _) = listener
		.accept()
		.map_err(|e| err_prefixed("Error: accept: ", e))?;
	let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
	let mut buf = [0u8; 4096];
	let n = stream.read(&mut buf).unwrap_or(0);
	let req_text = match std::str::from_utf8(&buf[..n]) {
		Ok(s) => std::borrow::Cow::Borrowed(s),
		Err(_) => String::from_utf8_lossy(&buf[..n]),
	};
	let first_line = req_text.lines().next().unwrap_or("GET / HTTP/1.1");
	let mut parts = first_line.split_ascii_whitespace();
	let method = parts.next().unwrap_or("GET");
	let path = parts.next().unwrap_or("/");
	let (status, body) = handler(method, path);
	let reason = match status {
		200 => "OK",
		404 => "Not Found",
		500 => "Internal Server Error",
		_ => "OK",
	};
	let mut resp = String::with_capacity(96 + reason.len() + body.len());
	resp.push_str("HTTP/1.1 ");
	push_u16_dec(&mut resp, status);
	resp.push(' ');
	resp.push_str(reason);
	resp.push_str("\r\nContent-Length: ");
	push_usize_dec(&mut resp, body.len());
	resp.push_str("\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n");
	resp.push_str(&body);
	let _ = stream.write_all(resp.as_bytes());
	let _ = stream.flush();
	Ok(addr)
}

/// Persistent background HTTP/1.1 server backed by `std::net::TcpListener`.
/// Each accepted connection runs `handler(method, url, headers)` inside an
/// isolated `js2wasm` `Session`.
pub fn start_server_background(
	bind_addr: &str,
	body_fn_src: String,
) -> Result<(String, std::sync::Arc<std::sync::atomic::AtomicBool>, std::thread::JoinHandle<()>), String> {
	use std::sync::Arc;
	use std::sync::atomic::{AtomicBool, Ordering};

	let listener = TcpListener::bind(bind_addr).map_err(|e| err_listen(bind_addr, &e))?;
	listener
		.set_nonblocking(true)
		.map_err(|e| err_prefixed("Error: set_nonblocking: ", e))?;
	let addr = listener
		.local_addr()
		.map_err(|e| err_prefixed("Error: local_addr: ", e))?
		.to_string();
	let stop = Arc::new(AtomicBool::new(false));
	let stop_flag = Arc::clone(&stop);

	let handle = std::thread::spawn(move || {
		while !stop_flag.load(Ordering::SeqCst) {
			match listener.accept() {
				Ok((mut stream, _)) => {
					let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
					let mut buf = [0u8; 4096];
					let n = stream.read(&mut buf).unwrap_or(0);
					let req_text = match std::str::from_utf8(&buf[..n]) {
						Ok(s) => std::borrow::Cow::Borrowed(s),
						Err(_) => String::from_utf8_lossy(&buf[..n]),
					};
					let first_line = req_text.lines().next().unwrap_or("GET / HTTP/1.1");
					let mut parts = first_line.split_ascii_whitespace();
					let method = parts.next().unwrap_or("GET");
					let path = parts.next().unwrap_or("/");
					let mut sess = crate::session::Session::create();
					let _ = sess.register_callback(1, &body_fn_src);
					let res = sess.invoke_callback(
						1,
						&[
							JsVal::Str(method.to_owned()),
							JsVal::Str(path.to_owned()),
						],
					);
					let body = if let Some(err) = res.error {
						err
					} else {
						res.value.as_str_lossy()
					};
					let mut resp = String::with_capacity(96 + body.len());
					resp.push_str("HTTP/1.1 200 OK\r\nContent-Length: ");
					push_usize_dec(&mut resp, body.len());
					resp.push_str("\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n");
					resp.push_str(&body);
					let _ = stream.write_all(resp.as_bytes());
					let _ = stream.flush();
				}
				Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
					std::thread::sleep(Duration::from_millis(5));
				}
				Err(_) => break,
			}
		}
	});
	Ok((addr, stop, handle))
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"METHODS" => Ok(JsVal::Array(
			METHODS.iter().map(|s| JsVal::Str((*s).to_owned())).collect(),
		)),
		"STATUS_CODES" => Ok(status_codes()),
		"get" => {
			let url = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			http_request_sync("GET", &url)
		}
		"request" => {
			let url = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let verb = args.get(1).map(JsVal::as_str_lossy).unwrap_or_else(|| "GET".to_owned());
			http_request_sync(&verb, &url)
		}
		other => Err(super::method_not_a_function("http", other)),
	}
}
