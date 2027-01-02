//! `node:zlib` implementation backed by `flate2` and `brotli`.

use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use flate2::write::{DeflateEncoder, GzEncoder, ZlibEncoder};

use crate::value::JsVal;

fn zlib_err(op: &str, e: std::io::Error) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(op.len() + 2 + 32);
	msg.push_str(op);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

pub fn gzip_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut enc = GzEncoder::new(Vec::new(), Compression::default());
	enc.write_all(input).map_err(|e| zlib_err("gzip error", e))?;
	enc.finish().map_err(|e| zlib_err("gzip finish error", e))
}

pub fn gunzip_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut dec = GzDecoder::new(input);
	let mut out = Vec::with_capacity(input.len().saturating_mul(2));
	dec.read_to_end(&mut out).map_err(|e| zlib_err("gunzip error", e))?;
	Ok(out)
}

pub fn deflate_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
	enc.write_all(input).map_err(|e| zlib_err("deflate error", e))?;
	enc.finish().map_err(|e| zlib_err("deflate finish error", e))
}

pub fn inflate_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut dec = ZlibDecoder::new(input);
	let mut out = Vec::with_capacity(input.len().saturating_mul(2));
	dec.read_to_end(&mut out).map_err(|e| zlib_err("inflate error", e))?;
	Ok(out)
}

pub fn deflate_raw_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
	enc.write_all(input).map_err(|e| zlib_err("deflateRaw error", e))?;
	enc.finish().map_err(|e| zlib_err("deflateRaw finish error", e))
}

pub fn inflate_raw_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut dec = DeflateDecoder::new(input);
	let mut out = Vec::with_capacity(input.len().saturating_mul(2));
	dec.read_to_end(&mut out).map_err(|e| zlib_err("inflateRaw error", e))?;
	Ok(out)
}

pub fn brotli_compress_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut out = Vec::new();
	{
		let mut enc = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
		enc.write_all(input).map_err(|e| zlib_err("brotliCompress error", e))?;
	}
	Ok(out)
}

pub fn brotli_decompress_sync(input: &[u8]) -> Result<Vec<u8>, String> {
	let mut dec = brotli::Decompressor::new(input, 4096);
	let mut out = Vec::with_capacity(input.len().saturating_mul(2));
	dec.read_to_end(&mut out).map_err(|e| zlib_err("brotliDecompress error", e))?;
	Ok(out)
}

pub fn constants() -> JsVal {
	JsVal::obj_from_pairs([
		("Z_NO_COMPRESSION", JsVal::Number(0.0)),
		("Z_BEST_SPEED", JsVal::Number(1.0)),
		("Z_BEST_COMPRESSION", JsVal::Number(9.0)),
		("Z_DEFAULT_COMPRESSION", JsVal::Number(-1.0)),
		("Z_OK", JsVal::Number(0.0)),
		("Z_STREAM_END", JsVal::Number(1.0)),
		("Z_DEFAULT_WINDOWBITS", JsVal::Number(15.0)),
		("BROTLI_DEFAULT_QUALITY", JsVal::Number(11.0)),
		("BROTLI_DEFAULT_WINDOW", JsVal::Number(22.0)),
	])
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	if method == "constants" {
		return Ok(constants());
	}
	let input = args.first().map(JsVal::borrow_bytes).unwrap_or_default();
	let out = match method {
		"gzipSync" | "gzip" | "createGzip" => gzip_sync(&input)?,
		"gunzipSync" | "gunzip" | "createGunzip" => gunzip_sync(&input)?,
		"deflateSync" | "deflate" | "createDeflate" => deflate_sync(&input)?,
		"inflateSync" | "inflate" | "createInflate" => inflate_sync(&input)?,
		"deflateRawSync" | "deflateRaw" => deflate_raw_sync(&input)?,
		"inflateRawSync" | "inflateRaw" => inflate_raw_sync(&input)?,
		"brotliCompressSync" | "brotliCompress" => brotli_compress_sync(&input)?,
		"brotliDecompressSync" | "brotliDecompress" => brotli_decompress_sync(&input)?,
		other => return Err(super::method_not_a_function("zlib", other)),
	};
	Ok(JsVal::Bytes(out))
}
