//! `node:url` implementation: `URL`, `URLSearchParams`, `fileURLToPath`, `pathToFileURL`.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};

use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};

use crate::value::JsVal;

#[derive(Default)]
struct ParamsStore {
	next_id: u64,
	tables: HashMap<u64, Vec<(String, String)>>,
}

static PARAMS: OnceLock<Mutex<ParamsStore>> = OnceLock::new();

fn params_store() -> &'static Mutex<ParamsStore> {
	PARAMS.get_or_init(|| Mutex::new(ParamsStore::default()))
}

pub fn create_search_params(init: &str) -> u64 {
	let trimmed = init.strip_prefix('?').unwrap_or(init);
	let mut pairs = Vec::new();
	if !trimmed.is_empty() {
		for part in trimmed.split('&') {
			if part.is_empty() {
				continue;
			}
			let (k, v) = part.split_once('=').unwrap_or((part, ""));
			pairs.push((
				crate::node::querystring::unescape(k),
				crate::node::querystring::unescape(v),
			));
		}
	}
	let mut s = params_store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.tables.insert(id, pairs);
	id
}

pub fn params_append(id: u64, key: &str, val: &str) {
	if let Some(list) = params_store().lock().unwrap().tables.get_mut(&id) {
		list.push((key.to_owned(), val.to_owned()));
	}
}

pub fn params_set(id: u64, key: &str, val: &str) {
	if let Some(list) = params_store().lock().unwrap().tables.get_mut(&id) {
		let mut replaced = false;
		list.retain_mut(|(k, v)| {
			if k == key {
				if !replaced {
					*v = val.to_owned();
					replaced = true;
					true
				} else {
					false
				}
			} else {
				true
			}
		});
		if !replaced {
			list.push((key.to_owned(), val.to_owned()));
		}
	}
}

pub fn params_get(id: u64, key: &str) -> Option<String> {
	params_store()
		.lock()
		.unwrap()
		.tables
		.get(&id)
		.and_then(|list| list.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()))
}

pub fn params_get_all(id: u64, key: &str) -> Vec<String> {
	params_store()
		.lock()
		.unwrap()
		.tables
		.get(&id)
		.map(|list| list.iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect())
		.unwrap_or_default()
}

pub fn params_delete(id: u64, key: &str) {
	if let Some(list) = params_store().lock().unwrap().tables.get_mut(&id) {
		list.retain(|(k, _)| k != key);
	}
}

pub fn params_sort(id: u64) {
	if let Some(list) = params_store().lock().unwrap().tables.get_mut(&id) {
		list.sort_by(|a, b| a.0.cmp(&b.0));
	}
}

pub fn params_to_string(id: u64) -> String {
	params_store()
		.lock()
		.unwrap()
		.tables
		.get(&id)
		.map(|list| {
			let mut out = String::with_capacity(list.len() * 24);
			for (i, (k, v)) in list.iter().enumerate() {
				if i > 0 {
					out.push('&');
				}
				crate::node::querystring::push_escape(&mut out, k);
				out.push('=');
				crate::node::querystring::push_escape(&mut out, v);
			}
			out
		})
		.unwrap_or_default()
}

const QUERY_SET: &AsciiSet = &CONTROLS.add(b' ').add(b'"').add(b'#').add(b'<').add(b'>').add(b'&').add(b'=').add(b'+');

pub fn parse_url(raw: &str, base: Option<&str>) -> Result<JsVal, String> {
	let full: std::borrow::Cow<'_, str> =
		if raw.contains("://") || raw.starts_with("file:") || raw.starts_with("data:") {
			std::borrow::Cow::Borrowed(raw)
		} else if let Some(b) = base {
			if let Some(scheme_end) = b.find("://") {
				let after = &b[scheme_end + 3..];
				let origin_len = scheme_end + 3 + after.find('/').unwrap_or(after.len());
				if raw.starts_with('/') {
					let origin = &b[..origin_len];
					let mut out = String::with_capacity(origin.len() + raw.len());
					out.push_str(origin);
					out.push_str(raw);
					std::borrow::Cow::Owned(out)
				} else {
					let origin = &b[..origin_len];
					let dir = crate::node::path::dirname(&b[origin_len..]);
					let dir_t = dir.trim_end_matches('/');
					let mut out = String::with_capacity(origin.len() + dir_t.len() + 1 + raw.len());
					out.push_str(origin);
					out.push_str(dir_t);
					out.push('/');
					out.push_str(raw);
					std::borrow::Cow::Owned(out)
				}
			} else {
				let mut msg = String::with_capacity(29 + b.len());
				msg.push_str("TypeError: Invalid base URL: ");
				msg.push_str(b);
				return Err(msg);
			}
		} else {
			let mut msg = String::with_capacity(24 + raw.len());
			msg.push_str("TypeError: Invalid URL: ");
			msg.push_str(raw);
			return Err(msg);
		};

	let full_str = full.as_ref();
	let (without_hash, hash) = match full_str.find('#') {
		Some(i) => (&full_str[..i], full_str[i..].to_owned()),
		None => (full_str, String::new()),
	};
	let (without_search, search) = match without_hash.find('?') {
		Some(i) => (&without_hash[..i], without_hash[i..].to_owned()),
		None => (without_hash, String::new()),
	};
	let Some(colon) = without_search.find(':') else {
		let mut msg = String::with_capacity(24 + raw.len());
		msg.push_str("TypeError: Invalid URL: ");
		msg.push_str(raw);
		return Err(msg);
	};
	let mut protocol = String::with_capacity(colon + 1);
	protocol.push_str(&without_search[..colon]);
	protocol.make_ascii_lowercase();
	protocol.push(':');
	let rest = &without_search[colon + 1..];
	let (authority, pathname) = if let Some(stripped) = rest.strip_prefix("//") {
		match stripped.find('/') {
			Some(i) => (&stripped[..i], stripped[i..].to_owned()),
			None => (stripped, "/".to_owned()),
		}
	} else {
		("", rest.to_owned())
	};

	let (userinfo, hostport) = match authority.rfind('@') {
		Some(i) => (&authority[..i], &authority[i + 1..]),
		None => ("", authority),
	};
	let (username, password) = match userinfo.find(':') {
		Some(i) => (userinfo[..i].to_owned(), userinfo[i + 1..].to_owned()),
		None => (userinfo.to_owned(), String::new()),
	};
	let (hostname, port) = if hostport.starts_with('[') {
		match hostport.find(']') {
			Some(i) => {
				let h = hostport[..=i].to_owned();
				let p = hostport[i + 1..].strip_prefix(':').unwrap_or("").to_owned();
				(h, p)
			}
			None => (hostport.to_owned(), String::new()),
		}
	} else {
		match hostport.rfind(':') {
			Some(i) => (hostport[..i].to_owned(), hostport[i + 1..].to_owned()),
			None => (hostport.to_owned(), String::new()),
		}
	};
	let host = if port.is_empty() {
		hostname.clone()
	} else {
		let mut out = String::with_capacity(hostname.len() + 1 + port.len());
		out.push_str(&hostname);
		out.push(':');
		out.push_str(&port);
		out
	};
	let origin = if protocol == "file:" || protocol == "data:" || host.is_empty() {
		"null".to_owned()
	} else {
		let mut out = String::with_capacity(protocol.len() + 2 + host.len());
		out.push_str(&protocol);
		out.push_str("//");
		out.push_str(&host);
		out
	};
	let href = if authority.is_empty() && !rest.starts_with("//") {
		let mut out = String::with_capacity(protocol.len() + pathname.len() + search.len() + hash.len());
		out.push_str(&protocol);
		out.push_str(&pathname);
		out.push_str(&search);
		out.push_str(&hash);
		out
	} else {
		let mut out = String::with_capacity(protocol.len() + 2 + authority.len() + pathname.len() + search.len() + hash.len());
		out.push_str(&protocol);
		out.push_str("//");
		out.push_str(authority);
		out.push_str(&pathname);
		out.push_str(&search);
		out.push_str(&hash);
		out
	};

	let mut m = BTreeMap::new();
	m.insert("href".to_owned(), JsVal::Str(href));
	m.insert("origin".to_owned(), JsVal::Str(origin));
	m.insert("protocol".to_owned(), JsVal::Str(protocol));
	m.insert("username".to_owned(), JsVal::Str(username));
	m.insert("password".to_owned(), JsVal::Str(password));
	m.insert("host".to_owned(), JsVal::Str(host));
	m.insert("hostname".to_owned(), JsVal::Str(hostname));
	m.insert("port".to_owned(), JsVal::Str(port));
	m.insert("pathname".to_owned(), JsVal::Str(pathname));
	m.insert("search".to_owned(), JsVal::Str(search));
	m.insert("hash".to_owned(), JsVal::Str(hash));
	Ok(JsVal::Object(m))
}

pub fn file_url_to_path(url: &str) -> Result<String, String> {
	let rest = url
		.strip_prefix("file://")
		.ok_or_else(|| {
			let mut msg = String::with_capacity(43 + url.len());
			msg.push_str("TypeError: The URL must be of scheme file: ");
			msg.push_str(url);
			msg
		})?;
	let path = rest.strip_prefix("localhost").unwrap_or(rest);
	if !path.as_bytes().contains(&b'%') {
		return Ok(path.to_owned());
	}
	Ok(percent_decode_str(path).decode_utf8_lossy().into_owned())
}

pub fn path_to_file_url(path: &str) -> String {
	let mut abs = if path.starts_with('/') {
		crate::node::path::normalize(path)
	} else {
		let cwd = std::env::current_dir()
			.map(|d| d.to_string_lossy().into_owned())
			.unwrap_or_else(|_| "/".to_owned());
		let mut s = String::with_capacity(cwd.len() + 1 + path.len());
		s.push_str(&cwd);
		if !path.is_empty() {
			s.push('/');
			s.push_str(path);
		}
		crate::node::path::normalize(&s)
	};
	if abs.len() > 1 && abs.ends_with('/') {
		let trimmed = abs.trim_end_matches('/').len();
		abs.truncate(trimmed.max(1));
	}
	let mut out = String::with_capacity(7 + abs.len() + 8);
	out.push_str("file://");
	for chunk in utf8_percent_encode(&abs, QUERY_SET) {
		out.push_str(chunk);
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"parse" => {
			let raw = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let base = args.get(1).and_then(|v| match v {
				JsVal::Undefined | JsVal::Null => None,
				other => Some(other.as_str_lossy()),
			});
			parse_url(&raw, base.as_deref())
		}
		"fileURLToPath" => {
			let raw = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(file_url_to_path(&raw)?))
		}
		"pathToFileURL" => {
			let raw = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(path_to_file_url(&raw)))
		}
		"domainToASCII" => {
			let raw = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(raw.to_ascii_lowercase()))
		}
		other => Err(super::method_not_a_function("url", other)),
	}
}
