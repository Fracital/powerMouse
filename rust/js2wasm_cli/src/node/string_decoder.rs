//! `node:string_decoder` implementation with multi-byte UTF-8 buffering.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::value::JsVal;

#[derive(Default)]
struct DecoderStore {
	next_id: u64,
	buffers: HashMap<u64, Vec<u8>>,
}

static STORE: OnceLock<Mutex<DecoderStore>> = OnceLock::new();

fn store() -> &'static Mutex<DecoderStore> {
	STORE.get_or_init(|| Mutex::new(DecoderStore::default()))
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"create" => {
			let mut s = store().lock().unwrap();
			s.next_id += 1;
			let id = s.next_id;
			s.buffers.insert(id, Vec::new());
			Ok(JsVal::Number(id as f64))
		}
		"write" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let chunk = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let mut s = store().lock().unwrap();
			let buf = s.buffers.entry(id).or_default();
			buf.extend_from_slice(&chunk);
			match std::str::from_utf8(buf) {
				Ok(valid) => {
					let out = valid.to_owned();
					buf.clear();
					Ok(JsVal::Str(out))
				}
				Err(e) => {
					let valid_up_to = e.valid_up_to();
					// SAFETY: Utf8Error::valid_up_to guarantees buf[..valid_up_to] is valid UTF-8.
					let out = unsafe { std::str::from_utf8_unchecked(&buf[..valid_up_to]) }.to_owned();
					if e.error_len().is_none() {
						buf.drain(..valid_up_to);
					} else {
						buf.clear();
					}
					Ok(JsVal::Str(out))
				}
			}
		}
		"end" => {
			let id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
			let mut s = store().lock().unwrap();
			let buf = s.buffers.entry(id).or_default();
			if let Some(extra) = args.get(1) {
				buf.extend_from_slice(&extra.borrow_bytes());
			}
			let out = match std::str::from_utf8(buf) {
				Ok(valid) => valid.to_owned(),
				Err(_) => String::from_utf8_lossy(buf).into_owned(),
			};
			buf.clear();
			Ok(JsVal::Str(out))
		}
		other => Err(super::method_not_a_function("StringDecoder", other)),
	}
}
