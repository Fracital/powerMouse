//! `node:crypto` implementation: real SHA-256/384/512, SHA-1, MD5, HMAC,
//! streaming `createHash` / `createHmac` handles, PBKDF2, randomUUID,
//! randomBytes, randomInt, timingSafeEqual.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use digest::Digest;
use hmac::{Hmac, Mac};
use sha2::{Sha256, Sha384, Sha512};

use crate::value::JsVal;

struct StreamHash {
	alg: String,
	key: Option<Vec<u8>>,
	buf: Vec<u8>,
	finalized: bool,
}

#[derive(Default)]
struct CryptoStore {
	next_id: u64,
	hashes: HashMap<u64, StreamHash>,
}

static STORE: OnceLock<Mutex<CryptoStore>> = OnceLock::new();

fn store() -> &'static Mutex<CryptoStore> {
	STORE.get_or_init(|| Mutex::new(CryptoStore::default()))
}

fn validate_hash_alg(algorithm: &str) -> Result<(), String> {
	match algorithm.len() {
		3 if algorithm.eq_ignore_ascii_case("md5") => Ok(()),
		4 if algorithm.eq_ignore_ascii_case("sha1") => Ok(()),
		5 if algorithm.eq_ignore_ascii_case("sha-1") => Ok(()),
		6 if algorithm.eq_ignore_ascii_case("sha256")
			|| algorithm.eq_ignore_ascii_case("sha384")
			|| algorithm.eq_ignore_ascii_case("sha512") =>
		{
			Ok(())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-256")
			|| algorithm.eq_ignore_ascii_case("sha-384")
			|| algorithm.eq_ignore_ascii_case("sha-512") =>
		{
			Ok(())
		}
		_ => Err(unsupported_digest_err(algorithm)),
	}
}

pub fn create_hash(alg: &str) -> Result<u64, String> {
	validate_hash_alg(alg)?;
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.hashes.insert(
		id,
		StreamHash {
			alg: alg.to_ascii_lowercase(),
			key: None,
			buf: Vec::new(),
			finalized: false,
		},
	);
	Ok(id)
}

pub fn create_hmac(alg: &str, key: &[u8]) -> Result<u64, String> {
	validate_hash_alg(alg)?;
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.hashes.insert(
		id,
		StreamHash {
			alg: alg.to_ascii_lowercase(),
			key: Some(key.to_vec()),
			buf: Vec::new(),
			finalized: false,
		},
	);
	Ok(id)
}

fn invalid_hash_handle(id: u64) -> String {
	let mut msg = String::with_capacity(47);
	msg.push_str("Error: invalid hash handle ");
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	let mut v = id;
	if v == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while v > 0 {
			i -= 1;
			buf[i] = b'0' + (v % 10) as u8;
			v /= 10;
		}
	}
	msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
	msg
}

fn unsupported_digest_err(algorithm: &str) -> String {
	let mut msg = String::with_capacity(36 + algorithm.len());
	msg.push_str("Error: Digest method not supported: ");
	msg.push_str(algorithm);
	msg
}

pub fn hash_update(id: u64, chunk: &[u8]) -> Result<u64, String> {
	let mut s = store().lock().unwrap();
	let h = s
		.hashes
		.get_mut(&id)
		.ok_or_else(|| invalid_hash_handle(id))?;
	if h.finalized {
		return Err("Error: Digest already called".to_owned());
	}
	h.buf.extend_from_slice(chunk);
	Ok(id)
}

pub fn hash_digest(id: u64, encoding: &str) -> Result<JsVal, String> {
	let (alg, key, data) = {
		let mut s = store().lock().unwrap();
		let h = s
			.hashes
			.get_mut(&id)
			.ok_or_else(|| invalid_hash_handle(id))?;
		if h.finalized {
			return Err("Error: Digest already called".to_owned());
		}
		h.finalized = true;
		(std::mem::take(&mut h.alg), h.key.take(), std::mem::take(&mut h.buf))
	};
	let bytes = if let Some(k) = key {
		hmac_bytes(&alg, &k, &data)?
	} else {
		hash_bytes(&alg, &data)?
	};
	Ok(encode_digest(&bytes, encoding))
}

pub fn get_hashes() -> JsVal {
	JsVal::Array(vec![
		JsVal::Str("md5".to_owned()),
		JsVal::Str("sha1".to_owned()),
		JsVal::Str("sha256".to_owned()),
		JsVal::Str("sha384".to_owned()),
		JsVal::Str("sha512".to_owned()),
	])
}

pub fn random_uuid() -> JsVal {
	let mut b = [0u8; 16];
	let _ = getrandom::getrandom(&mut b);
	// RFC 4122 version 4 and variant 1 bits
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut buf = [0u8; 36];
	let mut o = 0usize;
	for (i, &byte) in b.iter().enumerate() {
		if matches!(i, 4 | 6 | 8 | 10) {
			buf[o] = b'-';
			o += 1;
		}
		buf[o] = HEX[(byte >> 4) as usize];
		buf[o + 1] = HEX[(byte & 0x0f) as usize];
		o += 2;
	}
	// SAFETY: buf contains only ASCII hex digits and '-'.
	JsVal::Str(unsafe { String::from_utf8_unchecked(buf.to_vec()) })
}

pub fn random_bytes(size: usize) -> Result<JsVal, String> {
	let mut buf = vec![0u8; size];
	getrandom::getrandom(&mut buf).map_err(|e| {
		let es = e.to_string();
		let mut msg = String::with_capacity(20 + es.len());
		msg.push_str("randomBytes failed: ");
		msg.push_str(&es);
		msg
	})?;
	Ok(JsVal::Bytes(buf))
}

pub fn random_int(min: i64, max: i64) -> Result<JsVal, String> {
	if max <= min {
		return Err("RangeError: max must be greater than min".to_owned());
	}
	let span = (max as i128 - min as i128) as u64;
	let mut buf = [0u8; 8];
	getrandom::getrandom(&mut buf).map_err(|e| {
		let es = e.to_string();
		let mut msg = String::with_capacity(18 + es.len());
		msg.push_str("randomInt failed: ");
		msg.push_str(&es);
		msg
	})?;
	let val = min + (u64::from_le_bytes(buf) % span) as i64;
	Ok(JsVal::Number(val as f64))
}

pub fn timing_safe_equal(a: &[u8], b: &[u8]) -> Result<JsVal, String> {
	if a.len() != b.len() {
		return Err("RangeError: Input buffers must have the same byte length".to_owned());
	}
	let mut diff = 0u8;
	for (x, y) in a.iter().zip(b.iter()) {
		diff |= x ^ y;
	}
	Ok(JsVal::Bool(diff == 0))
}

pub fn encode_digest(bytes: &[u8], encoding: &str) -> JsVal {
	match encoding.len() {
		0 => JsVal::Bytes(bytes.to_vec()),
		3 if encoding.eq_ignore_ascii_case("hex") => JsVal::Str(hex::encode(bytes)),
		4 if encoding.eq_ignore_ascii_case("utf8") => JsVal::Str(match std::str::from_utf8(bytes) {
			Ok(s) => s.to_owned(),
			Err(_) => String::from_utf8_lossy(bytes).into_owned(),
		}),
		5 if encoding.eq_ignore_ascii_case("utf-8") => JsVal::Str(match std::str::from_utf8(bytes) {
			Ok(s) => s.to_owned(),
			Err(_) => String::from_utf8_lossy(bytes).into_owned(),
		}),
		6 if encoding.eq_ignore_ascii_case("base64") => {
			JsVal::Str(base64::engine::general_purpose::STANDARD.encode(bytes))
		}
		6 if encoding.eq_ignore_ascii_case("latin1")
			|| encoding.eq_ignore_ascii_case("binary") =>
		{
			if bytes.is_ascii() {
				// SAFETY: is_ascii() guarantees every byte is valid UTF-8.
				JsVal::Str(unsafe { std::str::from_utf8_unchecked(bytes) }.to_owned())
			} else {
				JsVal::Str(bytes.iter().map(|&b| b as char).collect())
			}
		}
		6 if encoding.eq_ignore_ascii_case("buffer") => JsVal::Bytes(bytes.to_vec()),
		9 if encoding.eq_ignore_ascii_case("base64url") => {
			JsVal::Str(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
		}
		_ => JsVal::Str(hex::encode(bytes)),
	}
}

pub fn hash_bytes(algorithm: &str, data: &[u8]) -> Result<Vec<u8>, String> {
	match algorithm.len() {
		3 if algorithm.eq_ignore_ascii_case("md5") => Ok(md5_digest(data).to_vec()),
		4 if algorithm.eq_ignore_ascii_case("sha1") => Ok(sha1_digest(data).to_vec()),
		5 if algorithm.eq_ignore_ascii_case("sha-1") => Ok(sha1_digest(data).to_vec()),
		6 if algorithm.eq_ignore_ascii_case("sha256") => {
			let mut h = Sha256::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		6 if algorithm.eq_ignore_ascii_case("sha384") => {
			let mut h = Sha384::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		6 if algorithm.eq_ignore_ascii_case("sha512") => {
			let mut h = Sha512::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-256") => {
			let mut h = Sha256::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-384") => {
			let mut h = Sha384::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-512") => {
			let mut h = Sha512::new();
			h.update(data);
			Ok(h.finalize().to_vec())
		}
		_ => Err(unsupported_digest_err(algorithm)),
	}
}

pub fn hmac_bytes(algorithm: &str, key: &[u8], data: &[u8]) -> Result<Vec<u8>, String> {
	match algorithm.len() {
		3 if algorithm.eq_ignore_ascii_case("md5") => Ok(hmac_raw(key, data, 64, md5_vec)),
		4 if algorithm.eq_ignore_ascii_case("sha1") => Ok(hmac_raw(key, data, 64, sha1_vec)),
		5 if algorithm.eq_ignore_ascii_case("sha-1") => Ok(hmac_raw(key, data, 64, sha1_vec)),
		6 if algorithm.eq_ignore_ascii_case("sha256") => {
			let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		6 if algorithm.eq_ignore_ascii_case("sha384") => {
			let mut mac = <Hmac<Sha384> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		6 if algorithm.eq_ignore_ascii_case("sha512") => {
			let mut mac = <Hmac<Sha512> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-256") => {
			let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-384") => {
			let mut mac = <Hmac<Sha384> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		7 if algorithm.eq_ignore_ascii_case("sha-512") => {
			let mut mac = <Hmac<Sha512> as Mac>::new_from_slice(key)
				.map_err(|e| {
					let es = e.to_string();
					let mut msg = String::with_capacity(12 + es.len());
					msg.push_str("HMAC error: ");
					msg.push_str(&es);
					msg
				})?;
			mac.update(data);
			Ok(mac.finalize().into_bytes().to_vec())
		}
		_ => Err(unsupported_digest_err(algorithm)),
	}
}

fn sha1_vec(data: &[u8]) -> Vec<u8> {
	sha1_digest(data).to_vec()
}

fn md5_vec(data: &[u8]) -> Vec<u8> {
	md5_digest(data).to_vec()
}

fn hmac_raw(key: &[u8], data: &[u8], block_size: usize, hash: fn(&[u8]) -> Vec<u8>) -> Vec<u8> {
	if block_size == 64 {
		let mut k = [0u8; 64];
		if key.len() > 64 {
			let hk = hash(key);
			k[..hk.len().min(64)].copy_from_slice(&hk[..hk.len().min(64)]);
		} else {
			k[..key.len()].copy_from_slice(key);
		}
		let mut ipad = Vec::with_capacity(64 + data.len());
		let mut opad = [0x5cu8; 84];
		for i in 0..64 {
			ipad.push(k[i] ^ 0x36);
			opad[i] ^= k[i];
		}
		ipad.extend_from_slice(data);
		let inner = hash(&ipad);
		let inner_len = inner.len().min(20);
		opad[64..64 + inner_len].copy_from_slice(&inner[..inner_len]);
		return hash(&opad[..64 + inner_len]);
	}
	let mut k = if key.len() > block_size {
		hash(key)
	} else {
		key.to_vec()
	};
	k.resize(block_size, 0);
	let mut ipad = Vec::with_capacity(block_size + data.len());
	let mut opad = vec![0x5cu8; block_size];
	for i in 0..block_size {
		ipad.push(k[i] ^ 0x36);
		opad[i] ^= k[i];
	}
	ipad.extend_from_slice(data);
	let inner = hash(&ipad);
	opad.extend_from_slice(&inner);
	hash(&opad)
}

/// Real RFC 2898 PBKDF2 implementation using `hmac_bytes`.
pub fn pbkdf2_sync(
	password: &[u8],
	salt: &[u8],
	iterations: usize,
	keylen: usize,
	digest_alg: &str,
) -> Result<Vec<u8>, String> {
	if iterations == 0 {
		return Err("RangeError: iterations must be > 0".to_owned());
	}
	let sample = hmac_bytes(digest_alg, password, b"")?;
	let hlen = sample.len();
	let blocks = keylen.div_ceil(hlen);
	let mut dk = Vec::with_capacity(blocks * hlen);

	for block_idx in 1..=(blocks as u32) {
		let mut msg = Vec::with_capacity(salt.len() + 4);
		msg.extend_from_slice(salt);
		msg.extend_from_slice(&block_idx.to_be_bytes());
		let mut u = hmac_bytes(digest_alg, password, &msg)?;
		let mut t = u.clone();
		for _ in 1..iterations {
			u = hmac_bytes(digest_alg, password, &u)?;
			for (tb, ub) in t.iter_mut().zip(u.iter()) {
				*tb ^= *ub;
			}
		}
		dk.extend_from_slice(&t);
	}
	dk.truncate(keylen);
	Ok(dk)
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"randomUUID" => Ok(random_uuid()),
		"randomBytes" => {
			let n = args.first().map(|v| v.as_i64().max(0) as usize).unwrap_or(0);
			random_bytes(n)
		}
		"randomInt" => {
			let (min, max) = if args.len() >= 2 {
				(args[0].as_i64(), args[1].as_i64())
			} else {
				(0, args.first().map(JsVal::as_i64).unwrap_or(0))
			};
			random_int(min, max)
		}
		"timingSafeEqual" => {
			let a = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let b = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			timing_safe_equal(&a, &b)
		}
		"getHashes" => Ok(get_hashes()),
		"createHash" => {
			let alg = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "sha256".to_owned());
			let id = create_hash(&alg)?;
			Ok(JsVal::obj_from_pairs([
				("__hash_id", JsVal::Number(id as f64)),
				("algorithm", JsVal::Str(alg)),
			]))
		}
		"createHmac" => {
			let alg = args.first().map(JsVal::as_str_lossy).unwrap_or_else(|| "sha256".to_owned());
			let key = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let id = create_hmac(&alg, &key)?;
			Ok(JsVal::obj_from_pairs([
				("__hash_id", JsVal::Number(id as f64)),
				("algorithm", JsVal::Str(alg)),
			]))
		}
		"update" => {
			let id = args.first().map(|v| match v {
				JsVal::Number(n) => *n as u64,
				JsVal::Object(m) => m.get("__hash_id").map(JsVal::as_i64).unwrap_or(0) as u64,
				_ => 0,
			}).unwrap_or(0);
			let data = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			hash_update(id, &data)?;
			Ok(JsVal::Number(id as f64))
		}
		"digest" => {
			let id = args.first().map(|v| match v {
				JsVal::Number(n) => *n as u64,
				JsVal::Object(m) => m.get("__hash_id").map(JsVal::as_i64).unwrap_or(0) as u64,
				_ => 0,
			}).unwrap_or(0);
			let enc = args
				.get(1)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("hex"));
			hash_digest(id, &enc)
		}
		"hash" => {
			let alg = args
				.first()
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("sha256"));
			let data = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let enc = args
				.get(2)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("hex"));
			let bytes = hash_bytes(&alg, &data)?;
			Ok(encode_digest(&bytes, &enc))
		}
		"hmac" => {
			let alg = args
				.first()
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("sha256"));
			let key = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let data = args.get(2).map(JsVal::borrow_bytes).unwrap_or_default();
			let enc = args
				.get(3)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("hex"));
			let bytes = hmac_bytes(&alg, &key, &data)?;
			Ok(encode_digest(&bytes, &enc))
		}
		"pbkdf2Sync" => {
			let pw = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
			let salt = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let iters = args.get(2).map(|v| v.as_i64().max(1) as usize).unwrap_or(1);
			let keylen = args.get(3).map(|v| v.as_i64().max(0) as usize).unwrap_or(32);
			let alg = args
				.get(4)
				.map(JsVal::borrow_str)
				.unwrap_or(std::borrow::Cow::Borrowed("sha256"));
			let out = pbkdf2_sync(&pw, &salt, iters, keylen, &alg)?;
			Ok(JsVal::Bytes(out))
		}
		"createCipheriv" => {
			let alg = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let key = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let iv = args.get(2).map(JsVal::borrow_bytes).unwrap_or_default();
			let pt = args.get(3).map(JsVal::borrow_bytes).unwrap_or_default();
			let ct = aes_cbc_encrypt(&alg, &key, &iv, &pt)?;
			Ok(JsVal::Bytes(ct))
		}
		"createDecipheriv" => {
			let alg = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let key = args.get(1).map(JsVal::borrow_bytes).unwrap_or_default();
			let iv = args.get(2).map(JsVal::borrow_bytes).unwrap_or_default();
			let ct = args.get(3).map(JsVal::borrow_bytes).unwrap_or_default();
			let pt = aes_cbc_decrypt(&alg, &key, &iv, &ct)?;
			Ok(JsVal::Bytes(pt))
		}
		"generateKeyPairSync" => Err(String::from(
			"Error: crypto.generateKeyPairSync requires an asymmetric crypto crate not present in offline cache",
		)),
		other => Err(super::method_not_a_function("crypto", other)),
	}
}

// ---------------------------------------------------------------------------
// FIPS 180-4 SHA-1
// ---------------------------------------------------------------------------

pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
	let mut h0: u32 = 0x67452301;
	let mut h1: u32 = 0xEFCDAB89;
	let mut h2: u32 = 0x98BADCFE;
	let mut h3: u32 = 0x10325476;
	let mut h4: u32 = 0xC3D2E1F0;

	let bit_len = (data.len() as u64) * 8;
	let chunks = data.chunks_exact(64);
	let rem = chunks.remainder();
	let mut tail = [0u8; 128];
	tail[..rem.len()].copy_from_slice(rem);
	tail[rem.len()] = 0x80;
	let tail_len = if rem.len() < 56 { 64 } else { 128 };
	tail[tail_len - 8..tail_len].copy_from_slice(&bit_len.to_be_bytes());

	for chunk in chunks.chain(tail[..tail_len].chunks_exact(64)) {
		let mut w = [0u32; 80];
		for i in 0..16 {
			w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
		}
		for i in 16..80 {
			w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
		}
		let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
		for (i, &wi) in w.iter().enumerate() {
			let (f, k) = match i {
				0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
				20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
				40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
				_ => (b ^ c ^ d, 0xCA62C1D6u32),
			};
			let temp = a
				.rotate_left(5)
				.wrapping_add(f)
				.wrapping_add(e)
				.wrapping_add(k)
				.wrapping_add(wi);
			e = d;
			d = c;
			c = b.rotate_left(30);
			b = a;
			a = temp;
		}
		h0 = h0.wrapping_add(a);
		h1 = h1.wrapping_add(b);
		h2 = h2.wrapping_add(c);
		h3 = h3.wrapping_add(d);
		h4 = h4.wrapping_add(e);
	}

	let mut out = [0u8; 20];
	out[0..4].copy_from_slice(&h0.to_be_bytes());
	out[4..8].copy_from_slice(&h1.to_be_bytes());
	out[8..12].copy_from_slice(&h2.to_be_bytes());
	out[12..16].copy_from_slice(&h3.to_be_bytes());
	out[16..20].copy_from_slice(&h4.to_be_bytes());
	out
}

// ---------------------------------------------------------------------------
// RFC 1321 MD5
// ---------------------------------------------------------------------------

pub fn md5_digest(data: &[u8]) -> [u8; 16] {
	const S: [u32; 64] = [
		7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
		5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
		4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
		6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
	];
	const K: [u32; 64] = [
		0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
		0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
		0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
		0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
		0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
		0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
		0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
		0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
	];

	let mut a0: u32 = 0x67452301;
	let mut b0: u32 = 0xefcdab89;
	let mut c0: u32 = 0x98badcfe;
	let mut d0: u32 = 0x10325476;

	let bit_len = (data.len() as u64) * 8;
	let chunks = data.chunks_exact(64);
	let rem = chunks.remainder();
	let mut tail = [0u8; 128];
	tail[..rem.len()].copy_from_slice(rem);
	tail[rem.len()] = 0x80;
	let tail_len = if rem.len() < 56 { 64 } else { 128 };
	tail[tail_len - 8..tail_len].copy_from_slice(&bit_len.to_le_bytes());

	for chunk in chunks.chain(tail[..tail_len].chunks_exact(64)) {
		let mut m = [0u32; 16];
		for i in 0..16 {
			m[i] = u32::from_le_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
		}
		let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
		for i in 0..64 {
			let (f, g) = match i {
				0..=15 => ((b & c) | ((!b) & d), i),
				16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
				32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
				_ => (c ^ (b | (!d)), (7 * i) % 16),
			};
			let f = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
			a = d;
			d = c;
			c = b;
			b = b.wrapping_add(f.rotate_left(S[i]));
		}
		a0 = a0.wrapping_add(a);
		b0 = b0.wrapping_add(b);
		c0 = c0.wrapping_add(c);
		d0 = d0.wrapping_add(d);
	}

	let mut out = [0u8; 16];
	out[0..4].copy_from_slice(&a0.to_le_bytes());
	out[4..8].copy_from_slice(&b0.to_le_bytes());
	out[8..12].copy_from_slice(&c0.to_le_bytes());
	out[12..16].copy_from_slice(&d0.to_le_bytes());
	out
}

// ---------------------------------------------------------------------------
// FIPS 197 Pure-Rust AES-128 / AES-256 CBC with PKCS#7 padding
// ---------------------------------------------------------------------------

const AES_SBOX: [u8; 256] = [
	0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
	0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
	0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
	0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
	0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
	0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
	0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
	0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
	0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
	0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
	0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
	0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
	0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
	0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
	0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
	0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
];

const AES_INV_SBOX: [u8; 256] = [
	0x52,0x09,0x6a,0xd5,0x30,0x36,0xa5,0x38,0xbf,0x40,0xa3,0x9e,0x81,0xf3,0xd7,0xfb,
	0x7c,0xe3,0x39,0x82,0x9b,0x2f,0xff,0x87,0x34,0x8e,0x43,0x44,0xc4,0xde,0xe9,0xcb,
	0x54,0x7b,0x94,0x32,0xa6,0xc2,0x23,0x3d,0xee,0x4c,0x95,0x0b,0x42,0xfa,0xc3,0x4e,
	0x08,0x2e,0xa1,0x66,0x28,0xd9,0x24,0xb2,0x76,0x5b,0xa2,0x49,0x6d,0x8b,0xd1,0x25,
	0x72,0xf8,0xf6,0x64,0x86,0x68,0x98,0x16,0xd4,0xa4,0x5c,0xcc,0x5d,0x65,0xb6,0x92,
	0x6c,0x70,0x48,0x50,0xfd,0xed,0xb9,0xda,0x5e,0x15,0x46,0x57,0xa7,0x8d,0x9d,0x84,
	0x90,0xd8,0xab,0x00,0x8c,0xbc,0xd3,0x0a,0xf7,0xe4,0x58,0x05,0xb8,0xb3,0x45,0x06,
	0xd0,0x2c,0x1e,0x8f,0xca,0x3f,0x0f,0x02,0xc1,0xaf,0xbd,0x03,0x01,0x13,0x8a,0x6b,
	0x3a,0x91,0x11,0x41,0x4f,0x67,0xdc,0xea,0x97,0xf2,0xcf,0xce,0xf0,0xb4,0xe6,0x73,
	0x96,0xac,0x74,0x22,0xe7,0xad,0x35,0x85,0xe2,0xf9,0x37,0xe8,0x1c,0x75,0xdf,0x6e,
	0x47,0xf1,0x1a,0x71,0x1d,0x29,0xc5,0x89,0x6f,0xb7,0x62,0x0e,0xaa,0x18,0xbe,0x1b,
	0xfc,0x56,0x3e,0x4b,0xc6,0xd2,0x79,0x20,0x9a,0xdb,0xc0,0xfe,0x78,0xcd,0x5a,0xf4,
	0x1f,0xdd,0xa8,0x33,0x88,0x07,0xc7,0x31,0xb1,0x12,0x10,0x59,0x27,0x80,0xec,0x5f,
	0x60,0x51,0x7f,0xa9,0x19,0xb5,0x4a,0x0d,0x2d,0xe5,0x7a,0x9f,0x93,0xc9,0x9c,0xef,
	0xa0,0xe0,0x3b,0x4d,0xae,0x2a,0xf5,0xb0,0xc8,0xeb,0xbb,0x3c,0x83,0x53,0x99,0x61,
	0x17,0x2b,0x04,0x7e,0xba,0x77,0xd6,0x26,0xe1,0x69,0x14,0x63,0x55,0x21,0x0c,0x7d,
];

const RCON: [u8; 11] = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

#[inline]
fn xtime(x: u8) -> u8 {
	(x << 1) ^ (((x >> 7) & 1) * 0x1b)
}

#[inline]
fn gmul(mut a: u8, mut b: u8) -> u8 {
	let mut p = 0u8;
	for _ in 0..8 {
		if (b & 1) != 0 {
			p ^= a;
		}
		a = xtime(a);
		b >>= 1;
	}
	p
}

fn aes_key_expansion(key: &[u8]) -> (usize, Vec<u8>) {
	let nk = key.len() / 4;
	let nr = nk + 6;
	let total_words = 4 * (nr + 1);
	let mut w = vec![0u8; total_words * 4];
	w[..key.len()].copy_from_slice(key);
	for i in nk..total_words {
		let mut temp = [w[(i - 1) * 4], w[(i - 1) * 4 + 1], w[(i - 1) * 4 + 2], w[(i - 1) * 4 + 3]];
		if i % nk == 0 {
			temp = [
				AES_SBOX[temp[1] as usize] ^ RCON[i / nk],
				AES_SBOX[temp[2] as usize],
				AES_SBOX[temp[3] as usize],
				AES_SBOX[temp[0] as usize],
			];
		} else if nk > 6 && i % nk == 4 {
			temp = [
				AES_SBOX[temp[0] as usize],
				AES_SBOX[temp[1] as usize],
				AES_SBOX[temp[2] as usize],
				AES_SBOX[temp[3] as usize],
			];
		}
		for j in 0..4 {
			w[i * 4 + j] = w[(i - nk) * 4 + j] ^ temp[j];
		}
	}
	(nr, w)
}

#[inline]
fn aes_add_round_key(s: &mut [u8; 16], rk: &[u8]) {
	let a = u128::from_ne_bytes(*s);
	let b = u128::from_ne_bytes(rk[..16].try_into().unwrap());
	*s = (a ^ b).to_ne_bytes();
}

fn aes_encrypt_block(input: &[u8; 16], nr: usize, rk: &[u8]) -> [u8; 16] {
	let mut s = *input;
	aes_add_round_key(&mut s, &rk[0..16]);
	for r in 1..nr {
		for b in &mut s {
			*b = AES_SBOX[*b as usize];
		}
		// ShiftRows
		let t = s;
		s[1] = t[5]; s[5] = t[9]; s[9] = t[13]; s[13] = t[1];
		s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
		s[3] = t[15]; s[7] = t[3]; s[11] = t[7]; s[15] = t[11];
		// MixColumns
		for c in 0..4 {
			let i = c * 4;
			let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
			s[i] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3;
			s[i + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3;
			s[i + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3);
			s[i + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2);
		}
		aes_add_round_key(&mut s, &rk[r * 16..(r + 1) * 16]);
	}
	for b in &mut s {
		*b = AES_SBOX[*b as usize];
	}
	let t = s;
	s[1] = t[5]; s[5] = t[9]; s[9] = t[13]; s[13] = t[1];
	s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
	s[3] = t[15]; s[7] = t[3]; s[11] = t[7]; s[15] = t[11];
	aes_add_round_key(&mut s, &rk[nr * 16..(nr + 1) * 16]);
	s
}

fn aes_decrypt_block(input: &[u8; 16], nr: usize, rk: &[u8]) -> [u8; 16] {
	let mut s = *input;
	aes_add_round_key(&mut s, &rk[nr * 16..(nr + 1) * 16]);
	for r in (1..nr).rev() {
		let t = s;
		s[1] = t[13]; s[5] = t[1]; s[9] = t[5]; s[13] = t[9];
		s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
		s[3] = t[7]; s[7] = t[11]; s[11] = t[15]; s[15] = t[3];
		for b in &mut s {
			*b = AES_INV_SBOX[*b as usize];
		}
		aes_add_round_key(&mut s, &rk[r * 16..(r + 1) * 16]);
		for c in 0..4 {
			let i = c * 4;
			let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
			s[i] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
			s[i + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
			s[i + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
			s[i + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
		}
	}
	let t = s;
	s[1] = t[13]; s[5] = t[1]; s[9] = t[5]; s[13] = t[9];
	s[2] = t[10]; s[6] = t[14]; s[10] = t[2]; s[14] = t[6];
	s[3] = t[7]; s[7] = t[11]; s[11] = t[15]; s[15] = t[3];
	for b in &mut s {
		*b = AES_INV_SBOX[*b as usize];
	}
	aes_add_round_key(&mut s, &rk[0..16]);
	s
}

fn invalid_key_len_err(got: usize, expected: usize) -> String {
	let mut msg = String::with_capacity(65);
	msg.push_str("RangeError: Invalid key length ");
	let mut buf = [0u8; 20];
	let push_num = |out: &mut String, mut v: usize, buf: &mut [u8; 20]| {
		let mut i = buf.len();
		if v == 0 {
			i -= 1;
			buf[i] = b'0';
		} else {
			while v > 0 {
				i -= 1;
				buf[i] = b'0' + (v % 10) as u8;
				v /= 10;
			}
		}
		out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
	};
	push_num(&mut msg, got, &mut buf);
	msg.push_str(" (expected ");
	push_num(&mut msg, expected, &mut buf);
	msg.push(')');
	msg
}

fn push_usize_dec(out: &mut String, mut v: usize) {
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	if v == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while v > 0 {
			i -= 1;
			buf[i] = b'0' + (v % 10) as u8;
			v /= 10;
		}
	}
	out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
}

fn unsupported_cipher_err(lower: &str) -> String {
	let mut msg = String::with_capacity(75 + lower.len());
	msg.push_str("Error: Unsupported cipher algorithm: ");
	msg.push_str(lower);
	msg.push_str(" (supported: aes-128-cbc, aes-256-cbc)");
	msg
}

fn invalid_len_err(prefix: &str, got: usize, expected: &str) -> String {
	let mut msg = String::with_capacity(prefix.len() + 20 + expected.len() + 12);
	msg.push_str(prefix);
	push_usize_dec(&mut msg, got);
	msg.push_str(" (expected ");
	msg.push_str(expected);
	msg.push(')');
	msg
}

pub fn aes_cbc_encrypt(alg: &str, key: &[u8], iv: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, String> {
	let expected_key = match alg.len() {
		11 if alg.eq_ignore_ascii_case("aes-128-cbc") => 16,
		11 if alg.eq_ignore_ascii_case("aes-256-cbc") => 32,
		_ => {
			let lower = alg.to_ascii_lowercase();
			return Err(unsupported_cipher_err(&lower));
		}
	};
	if key.len() != expected_key {
		return Err(invalid_key_len_err(key.len(), expected_key));
	}
	if iv.len() != 16 {
		return Err(invalid_len_err("RangeError: Invalid IV length ", iv.len(), "16"));
	}
	let (nr, rk) = aes_key_expansion(key);
	let pad_len = 16 - (plaintext.len() % 16);
	let mut prev = [0u8; 16];
	prev.copy_from_slice(iv);
	let mut out = Vec::with_capacity(plaintext.len() + pad_len);
	let chunks = plaintext.chunks_exact(16);
	let rem = chunks.remainder();
	for chunk in chunks {
		let a = u128::from_ne_bytes(chunk.try_into().unwrap());
		let b = u128::from_ne_bytes(prev);
		let block = (a ^ b).to_ne_bytes();
		let enc = aes_encrypt_block(&block, nr, &rk);
		out.extend_from_slice(&enc);
		prev = enc;
	}
	let mut tail = [pad_len as u8; 16];
	tail[..rem.len()].copy_from_slice(rem);
	tail = (u128::from_ne_bytes(tail) ^ u128::from_ne_bytes(prev)).to_ne_bytes();
	let enc = aes_encrypt_block(&tail, nr, &rk);
	out.extend_from_slice(&enc);
	Ok(out)
}

pub fn aes_cbc_decrypt(alg: &str, key: &[u8], iv: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
	let expected_key = match alg.len() {
		11 if alg.eq_ignore_ascii_case("aes-128-cbc") => 16,
		11 if alg.eq_ignore_ascii_case("aes-256-cbc") => 32,
		_ => {
			let lower = alg.to_ascii_lowercase();
			return Err(unsupported_cipher_err(&lower));
		}
	};
	if key.len() != expected_key {
		return Err(invalid_key_len_err(key.len(), expected_key));
	}
	if iv.len() != 16 || ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
		return Err("Error: bad decrypt (invalid IV or ciphertext block length)".to_owned());
	}
	let (nr, rk) = aes_key_expansion(key);
	let mut prev = [0u8; 16];
	prev.copy_from_slice(iv);
	let mut out = Vec::with_capacity(ciphertext.len());
	for chunk in ciphertext.chunks_exact(16) {
		let block: [u8; 16] = chunk.try_into().unwrap();
		let dec = aes_decrypt_block(&block, nr, &rk);
		let xored = (u128::from_ne_bytes(dec) ^ u128::from_ne_bytes(prev)).to_ne_bytes();
		out.extend_from_slice(&xored);
		prev = block;
	}
	let pad = *out.last().unwrap_or(&0) as usize;
	if pad == 0 || pad > 16 || pad > out.len() || !out[out.len() - pad..].iter().all(|&b| b == pad as u8) {
		return Err("Error: bad decrypt (invalid PKCS#7 padding)".to_owned());
	}
	out.truncate(out.len() - pad);
	Ok(out)
}

// ---------------------------------------------------------------------------
// NIST SP 800-38D Pure-Rust AES-256-GCM (CTR + GHASH in GF(2^128))
// ---------------------------------------------------------------------------

#[inline]
fn ghash_mul_u128(xv: u128, yv: u128) -> u128 {
	let mut v = yv;
	let mut z: u128 = 0;
	const R: u128 = 0xe100_0000_0000_0000_0000_0000_0000_0000;
	for i in (0..128).rev() {
		let xi = ((xv >> i) & 1).wrapping_neg();
		z ^= v & xi;
		let lsb = (v & 1).wrapping_neg();
		v = (v >> 1) ^ (R & lsb);
	}
	z
}

fn ghash_update(acc: &mut [u8; 16], h: &[u8; 16], data: &[u8]) {
	let mut acc_v = u128::from_be_bytes(*acc);
	let hv = u128::from_be_bytes(*h);
	let chunks = data.chunks_exact(16);
	let rem = chunks.remainder();
	for chunk in chunks {
		let block = u128::from_be_bytes([
			chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
			chunk[8], chunk[9], chunk[10], chunk[11], chunk[12], chunk[13], chunk[14], chunk[15],
		]);
		acc_v = ghash_mul_u128(acc_v ^ block, hv);
	}
	if !rem.is_empty() {
		let mut block = [0u8; 16];
		block[..rem.len()].copy_from_slice(rem);
		acc_v = ghash_mul_u128(acc_v ^ u128::from_be_bytes(block), hv);
	}
	*acc = acc_v.to_be_bytes();
}

fn inc32(counter: &mut [u8; 16]) {
	let v = u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]]).wrapping_add(1);
	counter[12..16].copy_from_slice(&v.to_be_bytes());
}

fn gctr(nr: usize, rk: &[u8], icb: &[u8; 16], input: &[u8]) -> Vec<u8> {
	let mut cb = *icb;
	let mut out = Vec::with_capacity(input.len());
	let chunks = input.chunks_exact(16);
	let rem = chunks.remainder();
	for chunk in chunks {
		let ks = aes_encrypt_block(&cb, nr, rk);
		let a = u128::from_ne_bytes(chunk.try_into().unwrap());
		let b = u128::from_ne_bytes(ks);
		let block = (a ^ b).to_ne_bytes();
		out.extend_from_slice(&block);
		inc32(&mut cb);
	}
	if !rem.is_empty() {
		let ks = aes_encrypt_block(&cb, nr, rk);
		let mut block = [0u8; 16];
		for (i, &b) in rem.iter().enumerate() {
			block[i] = b ^ ks[i];
		}
		out.extend_from_slice(&block[..rem.len()]);
	}
	out
}

pub fn aes_256_gcm_encrypt(
	key: &[u8],
	iv: &[u8],
	aad: &[u8],
	plaintext: &[u8],
) -> Result<(Vec<u8>, [u8; 16]), String> {
	if key.len() != 32 {
		return Err(invalid_len_err("RangeError: Invalid AES-256-GCM key length ", key.len(), "32"));
	}
	if iv.len() != 12 {
		return Err(invalid_len_err("RangeError: Invalid AES-256-GCM IV length ", iv.len(), "12"));
	}
	let (nr, rk) = aes_key_expansion(key);
	let h = aes_encrypt_block(&[0u8; 16], nr, &rk);
	let mut j0 = [0u8; 16];
	j0[..12].copy_from_slice(iv);
	j0[15] = 1;

	let mut icb = j0;
	inc32(&mut icb);
	let ciphertext = gctr(nr, &rk, &icb, plaintext);

	let mut s = [0u8; 16];
	ghash_update(&mut s, &h, aad);
	ghash_update(&mut s, &h, &ciphertext);
	let mut len_block = [0u8; 16];
	len_block[0..8].copy_from_slice(&((aad.len() as u64) * 8).to_be_bytes());
	len_block[8..16].copy_from_slice(&((ciphertext.len() as u64) * 8).to_be_bytes());
	ghash_update(&mut s, &h, &len_block);

	let enc_j0 = aes_encrypt_block(&j0, nr, &rk);
	let mut tag = [0u8; 16];
	for i in 0..16 {
		tag[i] = s[i] ^ enc_j0[i];
	}
	Ok((ciphertext, tag))
}

pub fn aes_256_gcm_decrypt(
	key: &[u8],
	iv: &[u8],
	aad: &[u8],
	ciphertext: &[u8],
	expected_tag: &[u8; 16],
) -> Result<Vec<u8>, String> {
	if key.len() != 32 {
		return Err(invalid_len_err("RangeError: Invalid AES-256-GCM key length ", key.len(), "32"));
	}
	if iv.len() != 12 {
		return Err(invalid_len_err("RangeError: Invalid AES-256-GCM IV length ", iv.len(), "12"));
	}
	let (nr, rk) = aes_key_expansion(key);
	let h = aes_encrypt_block(&[0u8; 16], nr, &rk);
	let mut j0 = [0u8; 16];
	j0[..12].copy_from_slice(iv);
	j0[15] = 1;

	let mut s = [0u8; 16];
	ghash_update(&mut s, &h, aad);
	ghash_update(&mut s, &h, ciphertext);
	let mut len_block = [0u8; 16];
	len_block[0..8].copy_from_slice(&((aad.len() as u64) * 8).to_be_bytes());
	len_block[8..16].copy_from_slice(&((ciphertext.len() as u64) * 8).to_be_bytes());
	ghash_update(&mut s, &h, &len_block);

	let enc_j0 = aes_encrypt_block(&j0, nr, &rk);
	let mut diff = 0u8;
	for i in 0..16 {
		diff |= (s[i] ^ enc_j0[i]) ^ expected_tag[i];
	}
	if diff != 0 {
		return Err("Error: Unsupported state or unable to authenticate data".to_owned());
	}
	let mut icb = j0;
	inc32(&mut icb);
	Ok(gctr(nr, &rk, &icb, ciphertext))
}
