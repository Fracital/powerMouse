//! Zero-dependency Rust/WASM core utilities for STomp VDOM:
//! - Fast raw LZ4 block compress/decompress (`lz4_compress`, `lz4_decompress`)
//! - Fast HTML5 flat-buffer tokenizer (`tokenize_html`)
//!
//! Exports a single-call linear-memory `wasm32-unknown-unknown` ABI matching
//! `rust/scoped_css` and `rust/lowerer` (`alloc`, `dealloc`, `out_ptr`, `out_len`).

#![allow(clippy::missing_safety_doc)]

pub mod html;
pub mod lz4;

#[cfg(target_arch = "wasm32")]
use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;

#[cfg(target_arch = "wasm32")]
const MAX_RETAINED_OUT_CAP: usize = 256 * 1024;

#[cfg(target_arch = "wasm32")]
thread_local! {
	static OUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
	static LZ4_TABLE: RefCell<(Option<Box<[u32; lz4::HASH_SIZE]>>, u32)> =
		const { RefCell::new((None, 1)) };
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alloc(len: usize) -> *mut u8 {
	if len == 0 {
		return std::ptr::null_mut();
	}
	let Ok(layout) = Layout::from_size_align(len, 1) else {
		return std::ptr::null_mut();
	};
	unsafe { std_alloc(layout) }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
	if len == 0 || ptr.is_null() {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, 1) {
		unsafe { std_dealloc(ptr, layout) };
	}
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
	OUT_BUF.with(|b| b.borrow().as_ptr())
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
	OUT_BUF.with(|b| b.borrow().len())
}

/// Clears `OUT_BUF` and releases its backing allocation if capacity exceeded 256 KB.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn clear_out() {
	OUT_BUF.with(|b| {
		let mut buf = b.borrow_mut();
		if buf.capacity() > MAX_RETAINED_OUT_CAP {
			*buf = Vec::new();
		} else {
			buf.clear();
		}
	});
}

/// Compresses `ptr..ptr+len` as a raw LZ4 block into `OUT_BUF`.
/// Returns `0` on success.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lz4_compress(ptr: *const u8, len: usize) -> i32 {
	let src = if len == 0 || ptr.is_null() {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	OUT_BUF.with(|b| {
		let mut out = b.borrow_mut();
		LZ4_TABLE.with(|t| {
			let mut guard = t.borrow_mut();
			let (ref mut table_opt, ref mut base) = *guard;
			let table = table_opt.get_or_insert_with(|| {
				vec![0u32; lz4::HASH_SIZE]
					.into_boxed_slice()
					.try_into()
					.unwrap()
			});
			lz4::compress_block_into(src, &mut out, table, base);
		});
	});
	0
}

/// Decompresses raw LZ4 block `ptr..ptr+len` into `OUT_BUF` up to `max_output_bytes`.
/// Returns `0` on success, `-1` on malformed input or overflow.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lz4_decompress(
	ptr: *const u8,
	len: usize,
	max_output_bytes: usize,
) -> i32 {
	let src = if len == 0 || ptr.is_null() {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	OUT_BUF.with(|b| {
		let mut out = b.borrow_mut();
		if lz4::decompress_block_into(src, max_output_bytes, &mut out) {
			0
		} else {
			out.clear();
			-1
		}
	})
}

/// Tokenizes UTF-8 HTML at `ptr..ptr+len` into `OUT_BUF` using the flat binary format.
/// Returns `0` on success, `-1` on invalid UTF-8.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tokenize_html(ptr: *const u8, len: usize) -> i32 {
	let bytes = if len == 0 || ptr.is_null() {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	let Ok(src) = std::str::from_utf8(bytes) else {
		OUT_BUF.with(|b| b.borrow_mut().clear());
		return -1;
	};
	OUT_BUF.with(|b| {
		let mut out = b.borrow_mut();
		html::tokenize_html_into(src, &mut out);
	});
	0
}

#[cfg(test)]
mod tests {
	use super::{html, lz4};

	fn read_u16(b: &[u8], off: usize) -> u16 {
		u16::from_le_bytes([b[off], b[off + 1]])
	}

	fn read_u32(b: &[u8], off: usize) -> u32 {
		u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
	}

	#[test]
	fn lz4_roundtrip_empty_small_and_repetitive() {
		for sample in [
			b"".as_slice(),
			b"hello".as_slice(),
			b"hello world! ".repeat(200).as_slice(),
			b"{\"op\":\"SET_ATTR\",\"nodeId\":42,\"value\":\"https://example.com/a/b/c\"}".repeat(80).as_slice(),
		] {
			let comp = lz4::compress_block(sample);
			let dec = lz4::decompress_block(&comp, sample.len().max(1024)).expect("decompress ok");
			assert_eq!(dec.as_slice(), sample);
			if sample.len() > 512 {
				assert!(comp.len() < sample.len(), "expected compression for repetitive input");
			}
		}
	}

	#[test]
	fn lz4_rejects_corrupt_and_overflow() {
		assert!(lz4::decompress_block(&[0x0f, 0x00, 0x00], 64).is_none());
		let sample = b"abcd".repeat(100);
		let comp = lz4::compress_block(&sample);
		assert!(lz4::decompress_block(&comp, 32).is_none());
	}

	#[test]
	fn lz4_reuses_table_with_base_rollover_and_rle_overlap() {
		let mut table = Box::new([0u32; lz4::HASH_SIZE]);
		let mut base = u32::MAX - 20;
		let mut comp = Vec::new();
		let mut dec = Vec::new();
		let rle = vec![b'A'; 4096];
		let pat = b"xyz12".repeat(500);
		for sample in [rle.as_slice(), pat.as_slice(), rle.as_slice(), b"tiny".as_slice()] {
			lz4::compress_block_into(sample, &mut comp, &mut table, &mut base);
			assert!(lz4::decompress_block_into(&comp, sample.len(), &mut dec));
			assert_eq!(dec.as_slice(), sample);
		}
	}

	#[test]
	fn html_tokenizer_comment_dash_and_unclosed_start_tag() {
		let input = "<!--a---><DIV ID=\"x\">hi</DIV><span a=\"1";
		let buf = html::tokenize_html(input);
		assert_eq!(read_u32(&buf, 0), 5);
		assert_eq!(buf[4], html::TOK_COMMENT);
		let clen = read_u32(&buf, 5) as usize;
		assert_eq!(&buf[9..9 + clen], b"a-");
		assert!(buf.ends_with(b"<span a=\"1"));

		// HTML5 abrupt-closing empty comments must not swallow the rest of the document.
		let abrupt = "<!--><p>ok</p><!---><span>after</span>";
		let abuf = html::tokenize_html(abrupt);
		assert_eq!(read_u32(&abuf, 0), 8);
		assert_eq!(abuf[4], html::TOK_COMMENT);
		assert_eq!(read_u32(&abuf, 5), 0);

		// Foreign-content CDATA inside <svg> preserves content including `>`.
		let svg_cdata = "<svg><text><![CDATA[a > b]]></text></svg>";
		let sbuf = html::tokenize_html(svg_cdata);
		let mut p = 4usize;
		let mut text_toks = Vec::new();
		while p < sbuf.len() {
			let kind = sbuf[p];
			p += 1;
			match kind {
				html::TOK_START_TAG => {
					let nl = read_u16(&sbuf, p) as usize;
					p += 2 + nl + 1;
					let ac = read_u16(&sbuf, p) as usize;
					p += 2;
					for _ in 0..ac {
						let kl = read_u16(&sbuf, p) as usize;
						p += 2 + kl;
						let vl = read_u32(&sbuf, p) as usize;
						p += 4 + vl;
					}
				}
				html::TOK_END_TAG => {
					let nl = read_u16(&sbuf, p) as usize;
					p += 2 + nl;
				}
				html::TOK_TEXT => {
					let tl = read_u32(&sbuf, p) as usize;
					p += 4;
					text_toks.push(String::from_utf8(sbuf[p..p + tl].to_vec()).unwrap());
					p += tl;
				}
				_ => panic!("unexpected kind {kind}"),
			}
		}
		assert_eq!(text_toks, vec!["a > b"]);

		// Foreign-content CDATA inside <math> and HTML5 script double-escaped state.
		let math_cdata = "<math><![CDATA[x < y > z]]></math><script><!-- var s = \"<script>inner</script>\"; --></script><script>const c = \"<!--\";</script>";
		let mbuf = html::tokenize_html(math_cdata);
		let mut mp = 4usize;
		let mut mtexts = Vec::new();
		while mp < mbuf.len() {
			let kind = mbuf[mp];
			mp += 1;
			match kind {
				html::TOK_START_TAG => {
					let nl = read_u16(&mbuf, mp) as usize;
					mp += 2 + nl + 1;
					let ac = read_u16(&mbuf, mp) as usize;
					mp += 2;
					for _ in 0..ac {
						let kl = read_u16(&mbuf, mp) as usize;
						mp += 2 + kl;
						let vl = read_u32(&mbuf, mp) as usize;
						mp += 4 + vl;
					}
				}
				html::TOK_END_TAG => {
					let nl = read_u16(&mbuf, mp) as usize;
					mp += 2 + nl;
				}
				html::TOK_TEXT => {
					let tl = read_u32(&mbuf, mp) as usize;
					mp += 4;
					mtexts.push(String::from_utf8(mbuf[mp..mp + tl].to_vec()).unwrap());
					mp += tl;
				}
				_ => panic!("unexpected kind {kind}"),
			}
		}
		assert_eq!(
			mtexts,
			vec![
				"x < y > z",
				"<!-- var s = \"<script>inner</script>\"; -->",
				"const c = \"<!--\";",
			]
		);

		// Additional HTML5 rawtext elements matching VirtualDOM.ts RAW_TEXT_ELEMENTS
		let extra_raw = "<xmp><div>raw1</div></xmp><noembed><b>raw2</b></noembed><noframes><i>raw3</i></noframes>";
		let rbuf = html::tokenize_html(extra_raw);
		let mut rp = 4usize;
		let mut rtexts = Vec::new();
		while rp < rbuf.len() {
			let kind = rbuf[rp];
			rp += 1;
			match kind {
				html::TOK_START_TAG => {
					let nl = read_u16(&rbuf, rp) as usize;
					rp += 2 + nl + 1;
					let ac = read_u16(&rbuf, rp) as usize;
					rp += 2;
					for _ in 0..ac {
						let kl = read_u16(&rbuf, rp) as usize;
						rp += 2 + kl;
						let vl = read_u32(&rbuf, rp) as usize;
						rp += 4 + vl;
					}
				}
				html::TOK_END_TAG => {
					let nl = read_u16(&rbuf, rp) as usize;
					rp += 2 + nl;
				}
				html::TOK_TEXT => {
					let tl = read_u32(&rbuf, rp) as usize;
					rp += 4;
					rtexts.push(String::from_utf8(rbuf[rp..rp + tl].to_vec()).unwrap());
					rp += tl;
				}
				_ => panic!("unexpected kind {kind}"),
			}
		}
		assert_eq!(rtexts, vec!["<div>raw1</div>", "<b>raw2</b>", "<i>raw3</i>"]);
	}

	#[test]
	fn lz4_malformed_and_truncated_inputs() {
		// Truncated literal length continuation
		assert!(lz4::decompress_block(&[0xf0], 64).is_none());
		assert!(lz4::decompress_block(&[0xf0, 0xff], 64).is_none());
		// Truncated literal payload
		assert!(lz4::decompress_block(&[0x50, b'a', b'b'], 64).is_none());
		// Truncated 1-byte offset
		assert!(lz4::decompress_block(&[0x10, b'a', 0x01], 64).is_none());
		// Offset 0 and offset > output length
		assert!(lz4::decompress_block(&[0x10, b'a', 0x00, 0x00], 64).is_none());
		assert!(lz4::decompress_block(&[0x10, b'a', 0x02, 0x00], 64).is_none());
		// Truncated match length continuation
		assert!(lz4::decompress_block(&[0x1f, b'a', 0x01, 0x00], 64).is_none());
		assert!(lz4::decompress_block(&[0x1f, b'a', 0x01, 0x00, 0xff], 64).is_none());
		// Valid overlapping short-offset match (offset = 2, match_len = 9)
		assert_eq!(
			lz4::decompress_block(&[0x25, b'a', b'b', 0x02, 0x00], 64).unwrap(),
			b"abababababa"
		);
		// Empty literal block
		assert_eq!(lz4::decompress_block(&[0x00], 0).unwrap(), b"");
		assert_eq!(lz4::decompress_block(&[], 0).unwrap(), b"");
	}

	#[test]
	fn html_tokenizer_handles_rawtext_script_attrs_and_comments() {
		let input = "<!DOCTYPE html><!--hi--><div ID=\"app\" disabled data-x='1<2'><span>ok</span><script>if(a<b){x=\"</div>\";}</script></div>";
		let buf = html::tokenize_html(input);
		let count = read_u32(&buf, 0);
		assert!(count >= 8, "expected at least 8 tokens, got {count}");
		let mut p = 4usize;
		let mut kinds = Vec::new();
		let mut script_text = String::new();
		let mut prev_start = String::new();
		while p < buf.len() {
			let kind = buf[p];
			p += 1;
			kinds.push(kind);
			match kind {
				html::TOK_DOCTYPE => {
					let n = read_u16(&buf, p) as usize;
					p += 2 + n;
				}
				html::TOK_COMMENT => {
					let n = read_u32(&buf, p) as usize;
					p += 4 + n;
				}
				html::TOK_START_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2;
					prev_start = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n + 1;
					let ac = read_u16(&buf, p) as usize;
					p += 2;
					for _ in 0..ac {
						let kl = read_u16(&buf, p) as usize;
						p += 2 + kl;
						let vl = read_u32(&buf, p) as usize;
						p += 4 + vl;
					}
				}
				html::TOK_END_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2 + n;
				}
				html::TOK_TEXT => {
					let n = read_u32(&buf, p) as usize;
					p += 4;
					if prev_start == "script" {
						script_text = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					}
					p += n;
				}
				_ => panic!("unknown kind {kind}"),
			}
		}
		assert_eq!(script_text, "if(a<b){x=\"</div>\";}");
		assert_eq!(kinds[0], html::TOK_DOCTYPE);
		assert_eq!(kinds[1], html::TOK_COMMENT);
	}

	#[test]
	fn html_tokenizer_svg_title_and_rawtext_parity() {
		let input = "<svg><title><span>ok</span></title><foreignObject><title><b>raw</b></title></foreignObject></svg><iframe><div>x</div></iframe>";
		let buf = html::tokenize_html(input);
		let mut p = 4usize;
		let mut events = Vec::new();
		while p < buf.len() {
			let kind = buf[p];
			p += 1;
			match kind {
				html::TOK_START_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2;
					let name = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n + 1;
					let ac = read_u16(&buf, p) as usize;
					p += 2;
					for _ in 0..ac {
						let kl = read_u16(&buf, p) as usize;
						p += 2 + kl;
						let vl = read_u32(&buf, p) as usize;
						p += 4 + vl;
					}
					events.push(format!("+<{name}>"));
				}
				html::TOK_END_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2;
					let name = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n;
					events.push(format!("-</{name}>"));
				}
				html::TOK_TEXT => {
					let n = read_u32(&buf, p) as usize;
					p += 4;
					let text = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n;
					events.push(format!("T:{text}"));
				}
				_ => panic!("unexpected kind {kind}"),
			}
		}
		assert_eq!(
			events,
			vec![
				"+<svg>",
				"+<title>",
				"+<span>",
				"T:ok",
				"-</span>",
				"-</title>",
				"+<foreignobject>",
				"+<title>",
				"T:<b>raw</b>",
				"-</title>",
				"-</foreignobject>",
				"-</svg>",
				"+<iframe>",
				"+<div>",
				"T:x",
				"-</div>",
				"-</iframe>",
			]
		);
	}

	#[test]
	fn html_tokenizer_unclosed_end_tag_no_duplicate_text() {
		let input = "hello</foo";
		let buf = html::tokenize_html(input);
		let count = read_u32(&buf, 0);
		assert_eq!(count, 1, "expected single text token");
		assert_eq!(buf[4], html::TOK_TEXT);
		let text_len = read_u32(&buf, 5) as usize;
		assert_eq!(&buf[9..9 + text_len], b"hello</foo");
		assert_eq!(9 + text_len, buf.len());
	}

	#[test]
	fn html_tokenizer_plaintext_and_scriptx_parity() {
		let plain_buf = html::tokenize_html("<plaintext></plaintext><b>raw</b>");
		// StartTag(plaintext) + Text("</plaintext><b>raw</b>") -- no EndTag.
		assert_eq!(read_u32(&plain_buf, 0), 2);
		assert_eq!(plain_buf[4], html::TOK_START_TAG);
		let off = 4 + 1 + 2 + "plaintext".len() + 1 + 2;
		assert_eq!(plain_buf[off], html::TOK_TEXT);
		let tlen = read_u32(&plain_buf, off + 1) as usize;
		assert_eq!(&plain_buf[off + 5..off + 5 + tlen], b"</plaintext><b>raw</b>");

		// </scriptx> must not terminate <script>.
		let sx_buf = html::tokenize_html("<script>var a='</scriptx>';</script>");
		assert_eq!(read_u32(&sx_buf, 0), 3);
	}

	#[test]
	fn html_tokenizer_comment_end_bang_parity() {
		let input = "<!--hi--!><p>ok</p>";
		let buf = html::tokenize_html(input);
		assert_eq!(read_u32(&buf, 0), 4);
		assert_eq!(buf[4], html::TOK_COMMENT);
		let clen = read_u32(&buf, 5) as usize;
		assert_eq!(&buf[9..9 + clen], b"hi");
		assert_eq!(buf[9 + clen], html::TOK_START_TAG);
	}

	#[test]
	fn adversarial_html_and_lz4_fuzz_does_not_panic() {
		const TOKENS: &[&str] = &[
			"<", ">", "</", "/>", "<!--", "-->", "<!-->", "<!--->", "<?", "<![CDATA[", "]]>",
			"<!DOCTYPE html>", "<script>", "</script>", "<style>", "</style>", "<svg>", "</svg>",
			"<math>", "</math>", "<foreignObject>", "</foreignObject>", "<title>", "</title>",
			"<div", " a=", "\"", "'", "b", "-", " ", "\n",
		];
		let mut state: u32 = 0x5eed_1234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut html_buf = String::with_capacity(256);
		let mut tok_out = Vec::new();
		for _ in 0..1500 {
			html_buf.clear();
			let count = (next() % 18) + 1;
			for _ in 0..count {
				html_buf.push_str(TOKENS[(next() as usize) % TOKENS.len()]);
			}
			html::tokenize_html_into(&html_buf, &mut tok_out);
			assert!(tok_out.len() >= 4);
		}
		let mut raw = Vec::with_capacity(128);
		let mut lz_out = Vec::new();
		for _ in 0..4000 {
			raw.clear();
			let len = (next() % 96) as usize;
			for _ in 0..len {
				raw.push(next() as u8);
			}
			let _ = lz4::decompress_block_into(&raw, 4096, &mut lz_out);
		}
	}

	#[test]
	fn html_tokenizer_rawtext_case_and_script_end_whitespace() {
		let input = "<title><b>t</b></TITLE><textarea><p>a</p></TextArea><xmp><i>x</i></XMP><noembed><u>n</u></NOEMBED><noframes><s>f</s></NOFRAMES><script>var s=1;</script \n/>";
		let buf = html::tokenize_html(input);
		let mut p = 4usize;
		let mut events = Vec::new();
		while p < buf.len() {
			let kind = buf[p];
			p += 1;
			match kind {
				html::TOK_START_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2;
					let name = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n + 1;
					let ac = read_u16(&buf, p) as usize;
					p += 2;
					for _ in 0..ac {
						let kl = read_u16(&buf, p) as usize;
						p += 2 + kl;
						let vl = read_u32(&buf, p) as usize;
						p += 4 + vl;
					}
					events.push(format!("+<{name}>"));
				}
				html::TOK_END_TAG => {
					let n = read_u16(&buf, p) as usize;
					p += 2;
					let name = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n;
					events.push(format!("-</{name}>"));
				}
				html::TOK_TEXT => {
					let n = read_u32(&buf, p) as usize;
					p += 4;
					let text = String::from_utf8(buf[p..p + n].to_vec()).unwrap();
					p += n;
					events.push(format!("T:{text}"));
				}
				_ => panic!("unexpected kind {kind}"),
			}
		}
		assert_eq!(
			events,
			vec![
				"+<title>",
				"T:<b>t</b>",
				"-</title>",
				"+<textarea>",
				"T:<p>a</p>",
				"-</textarea>",
				"+<xmp>",
				"T:<i>x</i>",
				"-</xmp>",
				"+<noembed>",
				"T:<u>n</u>",
				"-</noembed>",
				"+<noframes>",
				"T:<s>f</s>",
				"-</noframes>",
				"+<script>",
				"T:var s=1;",
				"-</script>",
			]
		);
	}

	#[test]
	fn html_tokenizer_and_lz4_multibyte_utf8_roundtrip() {
		let input = "<p title=\"🎉 中文\">hello 世界 🚀</p>";
		let buf = html::tokenize_html(input);
		assert!(read_u32(&buf, 0) >= 3);
		let mut p = 4usize;
		assert_eq!(buf[p], html::TOK_START_TAG);
		let n = read_u16(&buf, p + 1) as usize;
		p += 3 + n + 1;
		assert_eq!(read_u16(&buf, p), 1);
		let kl = read_u16(&buf, p + 2) as usize;
		p += 4 + kl;
		let vl = read_u32(&buf, p) as usize;
		assert_eq!(std::str::from_utf8(&buf[p + 4..p + 4 + vl]).unwrap(), "🎉 中文");
		p += 4 + vl;
		assert_eq!(buf[p], html::TOK_TEXT);
		let tl = read_u32(&buf, p + 1) as usize;
		assert_eq!(
			std::str::from_utf8(&buf[p + 5..p + 5 + tl]).unwrap(),
			"hello 世界 🚀"
		);

		let src = input.repeat(20);
		let mut comp = Vec::new();
		let mut decomp = Vec::new();
		let mut table = [0u32; lz4::HASH_SIZE];
		let mut base = 0u32;
		lz4::compress_block_into(src.as_bytes(), &mut comp, &mut table, &mut base);
		assert!(lz4::decompress_block_into(&comp, src.len(), &mut decomp));
		assert_eq!(decomp, src.as_bytes());
	}

	#[test]
	fn html_tokenizer_foreign_content_exit_tags_do_not_panic() {
		let input = "<svg><desc><p>1</p><br><font>a</font></desc></svg><math><mi>x</mi><mglyph/><malignmark/><p>2</p></math>";
		let mut out = Vec::new();
		html::tokenize_html_into(input, &mut out);
		assert!(read_u32(&out, 0) > 10);
	}

	#[test]
	fn lz4_decompress_rejects_truncated_and_overflow_streams() {
		// Extended literal length truncated at EOF.
		assert_eq!(lz4::decompress_block(&[0xf0], 64), None);
		// Truncated 2-byte match offset.
		assert_eq!(lz4::decompress_block(&[0x10, b'a', 0x01], 64), None);
		// Zero match offset.
		assert_eq!(lz4::decompress_block(&[0x10, b'a', 0x00, 0x00], 64), None);
		// Match offset past current output length.
		assert_eq!(lz4::decompress_block(&[0x10, b'a', 0x02, 0x00], 64), None);
		// Overlapping RLE copy (offset = 1, match_len = 15 + 4 = 19) -> 20 'x' bytes.
		let rle = [0x1f, b'x', 0x01, 0x00, 0x00];
		assert_eq!(lz4::decompress_block(&rle, 19), None);
		assert_eq!(lz4::decompress_block(&rle, 20), Some(vec![b'x'; 20]));
		// Overlapping multi-byte copy (offset = 3, match_len = 8) -> "abcabcabcab".
		let overlap3 = [0x34, b'a', b'b', b'c', 0x03, 0x00];
		assert_eq!(lz4::decompress_block(&overlap3, 11), Some(b"abcabcabcab".to_vec()));
		assert_eq!(lz4::decompress_block(&overlap3, 10), None);
	}

	#[test]
	fn deterministic_250_malformed_html_and_lz4_roundtrips() {
		let mut state: u32 = 0x2468_ace1;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div class=\"a b\" data-x='🎉'>",
			"<script>if(a<b)</script",
			"<svg><title><em>中文</em></title></svg>",
			"<math><mi>x</mi><p>unclosed",
			"<!-- dash -- > comment -->",
			"<textarea><b>&amp;</b></TEXTAREA>",
			"<img src=foo alt=\"unterminated",
			"plain text 🚀 &lt;ok&gt; 漢字",
			"</div></span>",
		];
		let mut out = Vec::new();
		let mut comp = Vec::new();
		let mut decomp = Vec::new();
		let mut table = [0u32; lz4::HASH_SIZE];
		let mut base = 0u32;
		for i in 0..250 {
			let mut doc = String::new();
			let pieces = (next() % 5) + 2;
			for _ in 0..pieces {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			// Tokenize full document and a UTF-8-boundary truncation.
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "short token buffer on iter {i}");
			let target = (next() as usize) % doc.len().max(1);
			let cut = doc
				.char_indices()
				.map(|(idx, _)| idx)
				.take_while(|&idx| idx <= target)
				.last()
				.unwrap_or(0);
			html::tokenize_html_into(&doc[..cut], &mut out);
			assert!(out.len() >= 4, "short truncated buffer on iter {i}");

			// Exact LZ4 roundtrip on the generated UTF-8 document.
			lz4::compress_block_into(doc.as_bytes(), &mut comp, &mut table, &mut base);
			assert!(
				lz4::decompress_block_into(&comp, doc.len(), &mut decomp),
				"lz4 decompress failed on iter {i}"
			);
			assert_eq!(decomp, doc.as_bytes(), "lz4 mismatch on iter {i}");
		}
	}

	#[test]
	fn lz4_rle_overlap_and_boundary_fuzz() {
		let mut state: u32 = 0x7f4a_7c15;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let periods = [1usize, 2, 3, 4, 7, 13];
		let mut comp = Vec::new();
		let mut decomp = Vec::new();
		let mut table = [0u32; lz4::HASH_SIZE];
		let mut base = 0u32;
		for i in 0..200 {
			let period = periods[(next() as usize) % periods.len()];
			let reps = ((next() % 40) + 2) as usize;
			let tail = (next() % 23) as usize;
			let mut src = Vec::with_capacity(period * reps + tail);
			for _ in 0..reps {
				for p in 0..period {
					src.push(((i + p) & 0xff) as u8);
				}
			}
			for t in 0..tail {
				src.push((next().wrapping_add(t as u32)) as u8);
			}
			lz4::compress_block_into(&src, &mut comp, &mut table, &mut base);
			assert!(
				lz4::decompress_block_into(&comp, src.len(), &mut decomp),
				"exact max_output_bytes failed on iter {i}"
			);
			assert_eq!(decomp, src, "roundtrip mismatch on iter {i}");
			if !src.is_empty() {
				assert!(
					!lz4::decompress_block_into(&comp, src.len() - 1, &mut decomp),
					"max_output_bytes - 1 should fail on iter {i}"
				);
			}
		}
	}

	#[test]
	fn html_entity_comment_svg_foreign_content_fuzz() {
		let mut state: u32 = 0x6c62_272e;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let parts = [
			"<!-->",
			"<!--->",
			"<!-- a --!>",
			"<!-- unclosed",
			"<svg><title><span>hi</span></title><desc><p>x</p></desc></svg>",
			"<math><mi>α</mi><mtext><b>y</b></mtext></math>",
			"<style>body{color:red}</STYLE \t>",
			"<script>var s='</scriptx>';</ScRiPt\n>",
			"&amp; &lt; &gt; &quot; &#65; &#x1F600; &notanentity;",
			"<![CDATA[raw <tag> & data]]>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = (next() % 5) + 1;
			for _ in 0..count {
				doc.push_str(parts[(next() as usize) % parts.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_malformed_table_form_template_noscript_fuzz() {
		let mut state: u32 = 0x9b12_34ef;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<table><tr><td>cell1<td>cell2</tr></table>",
			"<form action=/a><input name=x><form nested>ok</form>",
			"<template><div><slot></slot></div></template>",
			"<noscript><img src=x onerror=y></noscript>",
			"<noembed><b>raw</b></noembed>",
			"<noframes><i>raw</i></noframes>",
			"<xmp><tag>&amp;</xmp>",
			"<script>var a = \"</script\";</script>",
			"</table></tr></td>",
			"<plaintext>everything after",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let mut doc = String::new();
			let pieces = (next() % 4) + 1;
			for _ in 0..pieces {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_attribute_quoting_and_escape_fuzz() {
		let mut state: u32 = 0x1656_67b1;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let attrs = [
			"id=\"main\"",
			"class='a b c'",
			"disabled",
			"data-empty=\"\"",
			"data-unquoted=foo/bar",
			"xlink:href=\"#icon-🎉\"",
			"viewBox=\"0 0 100 100\"",
			"data-ent=\"&amp;&quot;&#x27;\"",
			"data-dup=1 data-dup=2",
			"title=\"unclosed",
		];
		let tags = ["div", "svg", "a", "input", "custom-el"];
		let mut out = Vec::new();
		for i in 0..220 {
			let tag = tags[(next() as usize) % tags.len()];
			let mut doc = format!("<{tag}");
			let count = (next() % 4) + 1;
			for _ in 0..count {
				doc.push(' ');
				doc.push_str(attrs[(next() as usize) % attrs.len()]);
			}
			if (i & 1) == 0 {
				doc.push_str(">ok</");
				doc.push_str(tag);
				doc.push('>');
			} else {
				doc.push_str("/>");
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_doctype_pi_cdata_svg_mathml_fuzz() {
		let mut state: u32 = 0x94d0_49bb;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let items = [
			"<!DOCTYPE html>",
			"<!doctype html PUBLIC \"-//W3C//DTD XHTML 1.0//EN\">",
			"<?xml version=\"1.0\" encoding=\"utf-8\"?>",
			"<?target foo=\"bar\"?>",
			"<![CDATA[<not-a-tag>&amp;🎉]]>",
			"<svg viewBox=\"0 0 10 10\"><path d=\"M0 0\"/><foreignObject><div>ok</div></foreignObject></svg>",
			"<math><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></math>",
			"<!DOCTYPE",
			"<![CDATA[unclosed",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let mut doc = String::new();
			let count = (next() % 4) + 1;
			for _ in 0..count {
				doc.push_str(items[(next() as usize) % items.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_numeric_hex_dec_entity_edge_fuzz() {
		let mut state: u32 = 0x8cb9_2ba7;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let entities = [
			"&#0;",
			"&#128;",
			"&#x00;",
			"&#xD800;",
			"&#x10FFFF;",
			"&#x110000;",
			"&#99999999999;",
			"&#123",
			"&#xAB",
			"&amp",
			"&nbsp;&copy;&mdash;",
			"&#x26;&#60;&#62;",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let e1 = entities[(next() as usize) % entities.len()];
			let e2 = entities[(next() as usize) % entities.len()];
			let doc = if (i & 1) == 0 {
				format!("<p data-e=\"{e1}\">{e2}</p>")
			} else {
				format!("{e1} text {e2}")
			};
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_nested_table_list_heading_formatting_fuzz() {
		let mut state: u32 = 0x3c6e_f372;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<table><tbody><tr><td>",
			"<tr><th>",
			"</td></tr></tbody></table>",
			"<ul><li>",
			"<ol><li>",
			"</li></ul>",
			"<h1>",
			"<h2>",
			"</h1>",
			"<b><i><a>",
			"</b></a></i>",
			"<em><strong><code>",
			"</strong></em></code>",
			"<p><div>",
			"</p></div>",
			"<br><hr>",
			"plain",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 3 + ((next() as usize) % 7);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn lz4_literal_run_and_match_offset_boundary_fuzz() {
		let mut state: u32 = 0x9b05_688c;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let lit_lens = [0usize, 1, 14, 15, 16, 269, 270, 525];
		let offsets = [1usize, 4, 8, 16, 64, 255, 256, 1024];
		let mut comp = Vec::new();
		let mut decomp = Vec::new();
		let mut table = [0u32; lz4::HASH_SIZE];
		let mut base = 0u32;
		for i in 0..220 {
			let lit_len = lit_lens[(next() as usize) % lit_lens.len()];
			let offset = offsets[((next() >> 4) as usize) % offsets.len()];
			let match_len = 4 + ((next() >> 8) as usize % 300);
			let mut src = Vec::with_capacity(lit_len + offset + match_len);
			for j in 0..(lit_len + offset) {
				let v = next().wrapping_add(j as u32) as u8;
				src.push(v);
			}
			let start = src.len() - offset;
			for j in 0..match_len {
				let b = src[start + (j % offset)];
				src.push(b);
			}
			lz4::compress_block_into(&src, &mut comp, &mut table, &mut base);
			assert!(
				lz4::decompress_block_into(&comp, src.len(), &mut decomp),
				"exact max_output_bytes failed on iter {i}"
			);
			assert_eq!(decomp, src, "roundtrip mismatch on iter {i}");
			assert!(
				!lz4::decompress_block_into(&comp, src.len() - 1, &mut decomp),
				"max_output_bytes - 1 should fail on iter {i}"
			);
		}
	}

	#[test]
	fn html_comment_rawtext_script_style_textarea_title_fuzz() {
		let mut state: u32 = 0x2c1b_3c6d;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<!--",
			"<!-->",
			"<!--->",
			"--!>",
			"-->",
			"<script><!--<script></script>--></script>",
			"<script type=\"x\"><!--",
			"</SCRIPT\t>",
			"<style>body{content:\"</stylex\"}</style>",
			"<textarea><p>&amp;</p></textarea>",
			"<title><b>t</b></TITLE>",
			"<xmp><script>1</script></xmp>",
			"<iframe srcdoc=\"<b>\">hi</iframe>",
			"<noembed><a></noembed>",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_svg_mathml_self_closing_attr_only_fuzz() {
		let mut state: u32 = 0x7061_7468;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg viewBox=\"0 0 10 10\"><path d=\"M0 0\"/></svg>",
			"<svg><foreignObject><div><span>ok</span></div></foreignObject></svg>",
			"<math><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></math>",
			"<math><annotation-xml encoding=\"text/html\"><p>hi</p></annotation-xml></math>",
			"<input disabled readonly checked data-a='1' data-b=2/>",
			"<img src=a.png alt=\"\" loading=lazy/>",
			"<br/><hr/><meta charset=utf-8/><link rel=icon/>",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_foreign_template_noscript_rawtext_recovery_fuzz() {
		let mut state: u32 = 0x1e37_79b9;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<template><svg><title>t</title></svg></template>",
			"<template shadowrootmode=open><style>.a{}</style></template>",
			"<noscript><img src=x></noscript>",
			"<svg><desc><p>break</p></desc></svg>",
			"<math><mtext><b>hi</b></mtext></math>",
			"<plaintext><a><b>",
			"<textarea><script>1</script></textarea>",
			"<select><option>1<option>2</select>",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_foster_table_colgroup_caption_rawtext_escape_fuzz() {
		let mut state: u32 = 0x61c8_8647;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<table><caption>t<table><caption>inner</caption></table>",
			"<table><colgroup><col span=2></colgroup>foster<tbody><tr><td>1",
			"<svg><foreignObject><p>x</p></foreignObject></svg>",
			"<math><annotation-xml encoding=text/html><div>a</div></annotation-xml></math>",
			"<script>var s=\"<\\/script>\";</script>",
			"<style>.a{content:\"</style\"}</style>",
			"<div data-x=\"unclosed",
			"<!--unclosed",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_template_svg_animate_mathml_foster_trunc_entity_fuzz() {
		let mut state: u32 = 0x7c9d_4e2f;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<template shadowrootmode=\"open\"><slot></slot></template>",
			"<svg><animate attributeName=\"x\"/><script>1</script><style>.s{}</style></svg>",
			"<math><mi>a</mi><mo>+</mo><mtext>b</mtext></math>",
			"<table>text<tbody><tr><td>cell</td></tr></tbody></table>",
			"&amp&#x12&#999&#",
			"&#xD800;&#x110000;&#0;",
			"<div a=\"&#x26\">",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			assert!(read_u32(&out, 0) >= 1, "expected >= 1 token on iter {i}");
		}
	}

	#[test]
	fn html_rawtext_endings_svg_mathml_comments_doctype_quirks_fuzz() {
		let mut state: u32 = 0x51ed_270b;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01 Transitional//EN\">",
			"<!doctype>",
			"<script></scriptx></SCRIPT\n\t>",
			"<style></stylex></STYLE>",
			"<textarea></textareax></TEXTAREA>",
			"<title></titlex></TITLE>",
			"<svg><foreignObject><div>hi</div></foreignObject><desc>d</desc></svg>",
			"<math><annotation-xml encoding=\"text/html\"><mi>x</mi></annotation-xml></math>",
			"<!-- a --!> <!--> <!--->",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 5);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_combined_foreign_table_template_rawtext_entity_fuzz() {
		let mut state: u32 = 0x3b4c_5d6e;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><foreignObject><table><caption>c</caption></table></foreignObject></svg>",
			"<math><annotation-xml encoding=text/html><p>&amp</p></annotation-xml></math>",
			"<table><colgroup><col></colgroup>text<tr><td>x",
			"<template shadowrootmode=open><style>.a{}</style></template>",
			"<script></scriptx></script><textarea></textarea>",
			"<!--unclosed",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave202_foreign_foster_template_rawtext_entity_fuzz() {
		let mut state: u32 = 0x2020_0202;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><foreignObject><math><mi>x</mi></math></foreignObject></svg>",
			"<table><caption>t</caption><colgroup><col span=2></colgroup>foster<tr><td>1</td></tr></table>",
			"<template shadowrootmode=closed><slot name=s></slot></template>",
			"<script><!--<script></scriptx>--></script>",
			"<style>body{content:\"</stylex\"}</style>",
			"&amp&#x1f&#1234&#",
			"<!-- abrupt --!>",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave208_attr_ns_sibling_roundtrip_malformed_fuzz() {
		let mut state: u32 = 0x2080_0208;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div id=\"a\" data-k='v' hidden xlink:href=\"#x\"></div>",
			"<svg xmlns=\"http://www.w3.org/2000/svg\"><g><use href=\"#i\"/></g></svg>",
			"<math xmlns=\"http://www.w3.org/1998/Math/MathML\"><mi>y</mi></math>",
			"<span>1</span><span>2</span><span>3</span>",
			"<p a=1 b=\"2\" c='3' a=dup>txt</p>",
			"</orphan><div",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave214_foreign_foster_noscript_entity_trunc_fuzz() {
		let mut state: u32 = 0x2140_0214;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><desc><p>x</p></desc><math><annotation-xml encoding=\"text/html\"><b>y</b></annotation-xml></math></svg>",
			"<table>text<div>foster</div><tbody><tr><td>a</table>",
			"<template><tr><td>t</td></tr></template><noscript><img src=x></noscript>",
			"<title>&lt;b&gt;</title><textarea></textareax></textarea><xmp><div></xmp>",
			"&#0;&#x0;&#xD800;&#x110000;&#999999999;&#x80;&#x1f;&#",
			"<div a=\"unterm",
			"</span",
			"<![CDATA[unterm",
			"<!--unterm",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave220_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2200_0220;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><foreignObject><div><math><mtext>x</mtext></math></div></foreignObject></svg>",
			"<table>foo<b>bar</b><tbody><tr><td>1</td></tr></tbody></table>",
			"<template shadowrootmode=open><style>.x{}</style></template><noscript><p>n</p></noscript>",
			"<script><!--<script></scripty>--></script><iframe src=x></iframe>",
			"<div id=a id=\"dup\" disabled data-v='k' unquoted=123></div>",
			"&quot;&#x27;&#60;&#x10ffff;&#x110000;&#x0;&#",
			"<a href=\"unterm",
			"</div",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave226_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2260_0226;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><title>t</title><foreignObject><math><mi>z</mi></math></foreignObject></svg>",
			"<table><caption>c</caption><div>foster</div><tr><td>v</td></tr></table>",
			"<template><noscript><img src=y></noscript></template>",
			"<style>a{content:\"</stylez\"}</style><textarea></textareaz></textarea>",
			"<input type=text type=\"hidden\" checked data-k='1' raw=abc>",
			"&amp;&#x26;&#38;&#xD800;&#x110000;&#0;&#",
			"<span title=\"open",
			"</p",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave232_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2320_0232;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><g><foreignObject><math><mi>q</mi></math></foreignObject></g></svg>",
			"<table><thead><tr><th>h</th></tr></thead><div>foster</div><tbody><tr><td>d</td></tr></tbody></table>",
			"<template shadowrootmode=closed><noscript><img src=z></noscript></template>",
			"<xmp><b>x</b></xmp><title>&lt;t&gt;</title>",
			"<div a=1 a=\"2\" hidden data-x='3' raw=ok></div>",
			"&lt;&#x3c;&#60;&#xDFFF;&#x110000;&#x0;&#",
			"<button disabled=\"open",
			"</table",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave238_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2380_0238;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><defs><filter><math><mn>8</mn></math></filter></defs></svg>",
			"<table><tfoot><tr><td>f</td></tr></tfoot><span>foster</span><tbody><tr><td>b</td></tr></tbody></table>",
			"<template shadowrootmode=open><noscript><link rel=stylesheet href=a></noscript></template>",
			"<textarea>&lt;b&gt;</textarea><noembed><script>1</script></noembed>",
			"<div class=a class=\"b\" hidden data-y='9' raw=ok></div>",
			"&gt;&#x3e;&#62;&#xD800;&#x110000;&#0;&#",
			"<select name=\"open",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave244_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2440_0244;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><symbol><foreignObject><math><mi>w</mi></math></foreignObject></symbol></svg>",
			"<table><caption>h</caption><p>foster</p><tbody><tr><td>z</td></tr></tbody></table>",
			"<template shadowrootmode=closed><noscript><meta charset=utf-8></noscript></template>",
			"<style>b{color:red}</style><script><!--<script></scriptz>--></script>",
			"<div id=x id=\"y\" autofocus data-z='4' raw=val></div>",
			"&apos;&#x27;&#39;&#xDFFF;&#x110000;&#x0;&#",
			"<img src=\"open",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave250_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2500_0250;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><marker><foreignObject><math><mi>v</mi></math></foreignObject></marker></svg>",
			"<table><caption>m</caption><b>foster</b><tbody><tr><td>k</td></tr></tbody></table>",
			"<template shadowrootmode=open><noscript><link rel=preload href=x></noscript></template>",
			"<style>p{margin:0}</style><textarea></textareaw></textarea><xmp><i></i></xmp>",
			"<div data-a=1 data-a=\"2\" hidden data-b='5' raw=ok></div>",
			"&amp;&#x26;&#38;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<video poster=\"open",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave256_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2560_0256;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><pattern><foreignObject><math><mn>6</mn></math></foreignObject></pattern></svg>",
			"<table><caption>n</caption><i>foster</i><tbody><tr><td>j</td></tr></tbody></table>",
			"<template shadowrootmode=closed><noscript><style>.n{}</style></noscript></template>",
			"<textarea>&lt;p&gt;</textarea><script><!--<script></scriptw>--></script>",
			"<div data-c=1 data-c=\"2\" readonly data-d='7' raw=ok></div>",
			"&lt;&#x3c;&#60;&#xDFFF;&#x10FFFF;&#x110000;&#0;&#",
			"<audio src=\"open",
			"</colgroup",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave262_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2620_0262;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><clipPath><foreignObject><math><mi>c</mi></math></foreignObject></clipPath></svg>",
			"<table><caption>k</caption><span>foster</span><tbody><tr><td>v</td></tr></tbody></table>",
			"<template shadowrootmode=open><noscript><link rel=icon href=f></noscript></template>",
			"<style>div{display:none}</style><textarea></textareav></textarea><xmp><span></span></xmp>",
			"<div data-e=1 data-e=\"2\" disabled data-f='8' raw=ok></div>",
			"&gt;&#x3e;&#62;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<iframe src=\"open",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave268_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2680_0268;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><switch><foreignObject><math><mi>s</mi></math></foreignObject></switch></svg>",
			"<table><caption>q</caption><b>foster</b><tbody><tr><td>r</td></tr></tbody></table>",
			"<template shadowrootmode=closed><noscript><img src=u></noscript></template>",
			"<style>a{color:blue}</style><textarea></textareau></textarea><xmp><p></p></xmp>",
			"<div data-g=1 data-g=\"2\" checked data-h='9' raw=ok></div>",
			"&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<object data=\"open",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave274_foreign_foster_template_entity_attr_trunc_fuzz() {
		let mut state: u32 = 0x2740_0274;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><mask><foreignObject><math><mn>4</mn></math></foreignObject></mask></svg>",
			"<table><caption>u</caption><em>foster</em><tbody><tr><td>p</td></tr></tbody></table>",
			"<template shadowrootmode=open><noscript><link rel=preload href=y></noscript></template>",
			"<style>b{margin:0}</style><textarea></textareat></textarea><xmp><b></b></xmp>",
			"<div data-i=1 data-i=\"2\" autofocus data-j='6' raw=ok></div>",
			"&quot;&#x22;&#34;&#xDFFF;&#x10FFFF;&#x110000;&#0;&#",
			"<source src=\"open",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..220 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave280_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x2800_0280;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div id=\"a&amp;b\" data-x='\"<&>' data-q=\"a\\\"b\" class=\"c1 c2\"><span>t</span></div>",
			"<template shadowrootmode=closed><slot name=\"s\"></slot></template>",
			"<svg><g><foreignObject><math><mi>x</mi></math></foreignObject></g></svg>",
			"<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>v</td></tr></tbody></table>",
			"<textarea></textareax></textarea><style>p{color:red}</style><xmp><i></i></xmp>",
			"&lt;&gt;&amp;&quot;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<input type=text value=\"unterminated",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave286_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x2860_0286;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section id=\"q&quot;r\" data-y='&lt;tag&gt;' data-p=\"c\\\"d\" class=\"a b\"><em>e</em></section>",
			"<template shadowrootmode=open><noscript><meta name=v content=1></noscript></template>",
			"<svg><defs><foreignObject><math><mo>+</mo></math></foreignObject></defs></svg>",
			"<table><caption>c</caption><tr><td>1</td><td>2</td></tr></table>",
			"<title></titlez></title><style>a{display:grid}</style><iframe srcdoc=\"<b></b>\"></iframe>",
			"&apos;&amp;&lt;&gt;&#x22;&#34;&#xDFFF;&#x10FFFF;&#x110000;&#0;&#",
			"<select name=\"open",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave292_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x2920_0292;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article id=\"m&amp;n\" data-z='&quot;v&quot;' data-k=\"e\\\"f\" class=\"x y\"><strong>s</strong></article>",
			"<template shadowrootmode=closed><slot name=\"main\"></slot></template>",
			"<svg><symbol><foreignObject><math><mn>9</mn></math></foreignObject></symbol></svg>",
			"<table><tbody><tr><td colspan=2>d</td></tr></tbody></table>",
			"<textarea></textareay></textarea><style>div{display:flex}</style><noembed><i></i></noembed>",
			"&lt;&gt;&amp;&quot;&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<option value=\"open",
			"</table",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave298_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x2980_0298;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header id=\"h&lt;i\" data-a='&amp;v&amp;' data-b=\"g\\\"h\" class=\"p q\"><span>u</span></header>",
			"<template shadowrootmode=open><slot name=\"alt\"></slot></template>",
			"<svg><clipPath><foreignObject><math><mi>z</mi></math></foreignObject></clipPath></svg>",
			"<table><tfoot><tr><td rowspan=2>f</td></tr></tfoot></table>",
			"<title></titleq></title><style>span{display:block}</style><xmp><p></p></xmp>",
			"&amp;&lt;&gt;&quot;&apos;&#x22;&#34;&#xDFFF;&#x10FFFF;&#x110000;&#0;&#",
			"<button title=\"open",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave304_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x3040_0304;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer id=\"f&gt;g\" data-c='&apos;w&apos;' data-d=\"i\\\"j\" class=\"r s\"><small>k</small></footer>",
			"<template shadowrootmode=closed><slot name=\"bot\"></slot></template>",
			"<svg><marker><foreignObject><math><mo>-</mo></math></foreignObject></marker></svg>",
			"<table><thead><tr><th>t</th></tr></thead><tbody><tr><td>m</td></tr></tbody></table>",
			"<textarea></textareaw></textarea><style>b{display:inline}</style><xmp><em></em></xmp>",
			"&lt;&gt;&amp;&quot;&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<label for=\"open",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave310_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x3100_0310;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main id=\"u&amp;v\" data-e='&lt;p&gt;' data-f=\"k\\\"l\" class=\"m n\"><span>o</span></main>",
			"<template shadowrootmode=open><slot name=\"top\"></slot></template>",
			"<svg><pattern><foreignObject><math><mn>7</mn></math></foreignObject></pattern></svg>",
			"<table><tbody><tr><td headers=\"h1\">q</td></tr></tbody></table>",
			"<title></titlep></title><style>p{display:block}</style><xmp><b></b></xmp>",
			"&amp;&lt;&gt;&quot;&apos;&#x22;&#34;&#xDFFF;&#x10FFFF;&#x110000;&#0;&#",
			"<fieldset name=\"open",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave316_dom_attr_escape_entity_clone_query_trunc_fuzz() {
		let mut state: u32 = 0x3160_0316;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside id=\"w&lt;x\" data-g='&amp;y&amp;' data-h=\"m\\\"n\" class=\"q r\"><span>z</span></aside>",
			"<template shadowrootmode=closed><slot name=\"side\"></slot></template>",
			"<svg><filter><foreignObject><math><mi>k</mi></math></foreignObject></filter></svg>",
			"<table><tbody><tr><td abbr=\"a1\">s</td></tr></tbody></table>",
			"<textarea></textareav></textarea><style>section{display:grid}</style><xmp><u></u></xmp>",
			"&lt;&gt;&amp;&quot;&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<dialog open title=\"open",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave322_dom_mutation_reparent_attr_escape_selector_fuzz() {
		let mut state: u32 = 0x3220_0322;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div id=\"0\" data-id=\"4294967295\" data-e='a&lt;b' data-q=\"c\\\"d\"><span id=\"1\">x</span></div>",
			"<template shadowrootmode=open><slot name=\"r\"></slot></template>",
			"<svg><g><foreignObject><math><mi>m</mi></math></foreignObject></g></svg>",
			"<table><tbody><tr><td data-c=1>v</td></tr></tbody></table>",
			"<textarea></textareaw></textarea><style>.s{display:flex}</style><xmp><i></i></xmp>",
			"&lt;&gt;&amp;&quot;&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<input id=\"999999\" value=\"unterminated",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave328_svg_mathml_rawtext_script_style_attr_trunc_fuzz() {
		let mut state: u32 = 0x3280_0328;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<svg><desc><foreignObject><math><annotation-xml encoding=\"text/html\"><div>x</div></annotation-xml></math></foreignObject></desc></svg>",
			"<script>var s=\"</script><style>a{color:red}</style>\";</script>",
			"<style>/*</style>*/.a{content:\"</style>\"}</style>",
			"<textarea></textareaz></textarea><title></titlex></title><xmp><script></script></xmp>",
			"<div data-k=1 data-k=\"2\" disabled data-m='a\\\"b' raw=ok></div>",
			"&lt;&gt;&amp;&quot;&apos;&#x27;&#39;&#xD800;&#x10FFFF;&#x110000;&#0;&#",
			"<script src=\"unterminated",
			"</foreignObject",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave334_dom_mutations_attr_escape_foreign_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3340_0334;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template>",
			"<div data-mut=\"a&quot;b&lt;c&gt;d&#39;e&amp;f\" class=\"x y z\" style=\"color:red\"><span>1</span><span>2</span></div>",
			"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><path d=\"M0 0L10 10\"/><foreignObject><div>hi</div></foreignObject></svg>",
			"<math><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><annotation-xml encoding=\"application/xhtml+xml\"><p>ok</p></annotation-xml></math>",
			"<script><!--<script>--></script><style>/*</style>*/b{content:'<'}</style>",
			"<textarea><b>not a tag</b></textarea><noembed><span>raw</span></noembed><iframe srcdoc=\"<p>x</p>\"></iframe>",
			"<form action=\"javascript:void(0)\"><input type=\"hidden\" name=\"a\" value=\"1\"><button disabled>go</button></form>",
			"<div data-trunc=\"open value",
			"</svg",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave340_dom_mutations_attr_escape_foreign_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3400_0340;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<table><thead><tr><th>h</th></tr></thead><tbody><tr><td><template><span>t</span></template></td></tr></tbody></table>",
			"<svg><g transform=\"scale(1)\"><title>t</title><foreignObject><p data-e=\"&lt;&amp;&quot;&apos;\">p</p></foreignObject></g></svg>",
			"<math><mstyle><mtext>m</mtext></mstyle><annotation-xml encoding=\"text/html\"><b>b</b></annotation-xml></math>",
			"<script>/*</script>*/const x=\"<style></style>\";</script><style>a::before{content:\"</style>\"}</style>",
			"<title></titlez></title><textarea><div id=1>raw</div></textarea><noframes>nf</noframes>",
			"<div a=\"1\" a='2' b=3 c=\"&x27;&#x0;&#x110000;\" hidden></div>",
			"<iframe src=\"about:blank\" sandbox=\"allow-scripts",
			"</math",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave346_dom_mutations_attr_escape_foreign_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3460_0346;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<select><optgroup label=\"g\"><option selected value=\"1&amp;2\">o</option></optgroup></select>",
			"<svg><defs><filter id=\"f\"><feGaussianBlur stdDeviation=\"2\"/></filter></defs><foreignObject><span>x</span></foreignObject></svg>",
			"<math><mfrac><mi>a</mi><mi>b</mi></mfrac><annotation-xml encoding=\"text/html\"><div>y</div></annotation-xml></math>",
			"<script type=\"module\">const t=`</script><style></style>`;</script><style>@layer a{b{content:\"</style>\"}}</style>",
			"<xmp><title>t</title></xmp><textarea><b>b</b></textarea><noscript><img src=x onerror=y></noscript>",
			"<div data-q=\"a&quot;b'c\" data-r='x&lt;y' checked=checked disabled></div>",
			"<a href=\"https://example.com/?k=1&amp;v=2",
			"</foreignObject",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave352_dom_mutations_attr_escape_foreign_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3520_0352;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary>s</summary><dialog open><p data-d=\"1&lt;2&gt;3\">d</p></dialog></details>",
			"<svg viewBox=\"0 0 24 24\"><symbol id=\"i\"><path d=\"M1 1h22\"/></symbol><foreignObject><b>z</b></foreignObject></svg>",
			"<math><msqrt><mi>n</mi></msqrt><annotation-xml encoding=\"application/xhtml+xml\"><span>s</span></annotation-xml></math>",
			"<script>var u=\"</script><style></style>\";</script><style>/*</style>*/.x{content:\"</style>\"}</style>",
			"<textarea></textareaw></textarea><title></titlew></title><plaintext><div id=x>",
			"<img src=\"x\" srcset=\"a 1x, b 2x\" alt=\"&quot;hi&apos;&amp;\" loading=lazy>",
			"<button type=\"submit\" formaction=\"/go?a=1&amp;b=2",
			"</svg",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave358_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3580_0358;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div><div><div><div><div><span>deep</span></div></div></div></div></div>",
			"<div data-u=\"&#xD800;&#xDC00;&#xDFFF;&#x110000;&lt;&gt;&amp;&quot;&apos;\" data-utf8=\"\u{00e9}\u{65e5}\u{1f525}\"></div>",
			"<template shadowrootmode=\"open\"><slot></slot></template><noscript><p>ns</p></noscript>",
			"<svg><foreignObject><math><mtext>m</mtext></math></foreignObject></svg>",
			"<script>var s=\"</script><style></style>\";</script><style>a{content:\"</style>\"}</style>",
			"<textarea><b>raw</b></textarea><title>t</title><xmp><p>x</p></xmp>",
			"<input type=\"text\" value=\"unterminated&#x27",
			"</div",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave364_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3640_0364;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><main><aside><nav><ul><li><a>deep</a></li></ul></nav></aside></main></article></section>",
			"<div data-s=\"&#xD801;&#xDC01;&#xDFFE;&#x110001;&amp;&lt;&gt;&quot;&apos;\" data-u=\"\u{00fc}\u{2603}\u{1f680}\"></div>",
			"<template><slot name=\"body\"></slot></template><dialog open><p>ok</p></dialog>",
			"<svg><g><foreignObject><math><mi>x</mi></math></foreignObject></g></svg>",
			"<script>const x=\"</script><style></style>\";</script><style>p{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><p>n</p></noembed>",
			"<form action=\"/x?a=1&amp;b=2\"><input value=\"open&#x22",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave370_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3700_0370;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<div><div><div><span><b><i><u>deep</u></i></b></span></div></div></div>",
			"<div data-x=\"&#xD802;&#xDC02;&#xDFFD;&#x110002;&lt;&gt;&amp;&quot;&apos;\" data-y=\"\u{00e4}\u{2713}\u{1f389}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details><summary>k</summary></details>",
			"<svg><desc><foreignObject><math><mn>42</mn></math></foreignObject></desc></svg>",
			"<script>var y=\"</script><style></style>\";</script><style>b{content:\"</style>\"}</style>",
			"<textarea><em>raw</em></textarea><title>t</title><xmp><span>x</span></xmp>",
			"<a href=\"/go?x=1&amp;y=2\" title=\"trunc&#x27",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave376_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3760_0376;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><nav><div><span><a>deep</a></span></div></nav></header></main>",
			"<div data-a=\"&#xD803;&#xDC03;&#xDFFC;&#x110003;&amp;&lt;&gt;&quot;&apos;\" data-b=\"\u{00f6}\u{2605}\u{1f525}\"></div>",
			"<template shadowrootmode=\"open\"><slot></slot></template><dialog><p>ok</p></dialog>",
			"<svg><title>s</title><foreignObject><math><mi>z</mi></math></foreignObject></svg>",
			"<script>let z=\"</script><style></style>\";</script><style>i{content:\"</style>\"}</style>",
			"<textarea><strong>raw</strong></textarea><title>t</title><noframes><p>n</p></noframes>",
			"<img src=\"/a.png?x=1&amp;y=2\" alt=\"open&#x22",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave382_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3820_0382;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><section><div><p><span><b>deep</b></span></p></div></section></footer>",
			"<div data-c=\"&#xD804;&#xDC04;&#xDFFB;&#x110004;&lt;&gt;&amp;&quot;&apos;\" data-d=\"\u{00e9}\u{2602}\u{1f600}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"x\"></slot></template><fieldset><legend>l</legend></fieldset>",
			"<svg><g><foreignObject><math><mo>+</mo></math></foreignObject></g></svg>",
			"<script>var w=\"</script><style></style>\";</script><style>span{content:\"</style>\"}</style>",
			"<textarea><b>raw</b></textarea><title>t</title><xmp><i>x</i></xmp>",
			"<video poster=\"/p.png?a=1&amp;b=2\" controls=\"trunc&#x27",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave388_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3880_0388;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave394_dom_mutations_attr_escape_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x3940_0394;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave400_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4000_0400;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave406_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4060_0406;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave412_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4120_0412;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave418_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4180_0418;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave424_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4240_0424;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave430_dom_ops_attr_deep_surrogate_trunc_fuzz() {
		let mut state: u32 = 0x4300_0430;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave436_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4360_0436;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave442_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4420_0442;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave448_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4480_0448;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave454_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4540_0454;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave460_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4600_0460;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave466_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4660_0466;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave472_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4720_0472;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave478_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4780_0478;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave484_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4840_0484;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave490_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4900_0490;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave496_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4960_0496;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave502_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5020_0502;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave508_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5080_0508;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave514_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5140_0514;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave520_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5200_0520;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave526_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5260_0526;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave532_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5320_0532;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave538_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5380_0538;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave544_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5440_0544;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave550_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5500_0550;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave556_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5560_0556;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave562_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5620_0562;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave568_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5680_0568;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave574_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5740_0574;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave580_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5800_0580;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave586_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5860_0586;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave592_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5920_0592;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave598_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x5980_0598;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave604_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6040_0604;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave610_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6100_0610;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD805;&#xDC05;&#xDFFA;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00f1}\u{2600}\u{1f680}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>y</mi></math></foreignObject></defs></svg>",
			"<script>const q=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>t</title><noembed><span>n</span></noembed>",
			"<audio src=\"/s.mp3?a=1&amp;b=2\" title=\"open&#x22",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave616_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6160_0616;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD806;&#xDC06;&#xDFFB;&#x110006;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00e9}\u{2601}\u{1f681}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>z</mi></math></foreignObject></defs></svg>",
			"<script>const r=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><b>raw</b></textarea><title>u</title><noembed><span>p</span></noembed>",
			"<video src=\"/v.mp4?a=1&amp;b=2\" title=\"open&#x22",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave622_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6220_0622;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD807;&#xDC07;&#xDFFC;&#x110007;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ea}\u{2602}\u{1f682}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>w</mi></math></foreignObject></defs></svg>",
			"<script>const s=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><em>raw</em></textarea><title>v</title><noembed><span>q</span></noembed>",
			"<img src=\"/i.png?a=1&amp;b=2\" title=\"open&#x22",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave628_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6280_0628;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD808;&#xDC08;&#xDFFD;&#x110008;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00eb}\u{2603}\u{1f683}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>v</mi></math></foreignObject></defs></svg>",
			"<script>const t=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><u>raw</u></textarea><title>w</title><noembed><span>r</span></noembed>",
			"<link rel=\"stylesheet\" href=\"/c.css?a=1&amp;b=2\" title=\"open&#x22",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave634_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6340_0634;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD809;&#xDC09;&#xDFFE;&#x110009;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ec}\u{2604}\u{1f684}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>u</mi></math></foreignObject></defs></svg>",
			"<script>const u=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><small>raw</small></textarea><title>x</title><noembed><span>t</span></noembed>",
			"<source src=\"/m.webm?a=1&amp;b=2\" title=\"open&#x22",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave640_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6400_0640;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80A;&#xDC0A;&#xDFFF;&#x11000A;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{2605}\u{1f685}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>t</mi></math></foreignObject></defs></svg>",
			"<script>const v=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><strong>raw</strong></textarea><title>y</title><noembed><span>v</span></noembed>",
			"<track src=\"/t.vtt?a=1&amp;b=2\" title=\"open&#x22",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave646_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6460_0646;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80B;&#xDC0B;&#xDFFF;&#x11000B;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ee}\u{2606}\u{1f686}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>s</mi></math></foreignObject></defs></svg>",
			"<script>const w=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><code>raw</code></textarea><title>z</title><noembed><span>w</span></noembed>",
			"<object data=\"/o.pdf?a=1&amp;b=2\" title=\"open&#x22",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave652_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6520_0652;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80C;&#xDC0C;&#xDFFE;&#x11000C;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ef}\u{2607}\u{1f687}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>r</mi></math></foreignObject></defs></svg>",
			"<script>const x=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><mark>raw</mark></textarea><title>a</title><noembed><span>x</span></noembed>",
			"<embed src=\"/e.swf?a=1&amp;b=2\" title=\"open&#x22",
			"</form",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave658_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6580_0658;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80D;&#xDC0D;&#xDFFE;&#x11000D;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ea}\u{2608}\u{1f688}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>q</mi></math></foreignObject></defs></svg>",
			"<script>const y=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><kbd>raw</kbd></textarea><title>b</title><noembed><span>y</span></noembed>",
			"<meta http-equiv=\"refresh\" content=\"0;url=/x?a=1&amp;b=2\" title=\"open&#x22",
			"</table",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave664_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6640_0664;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80E;&#xDC0E;&#xDFFF;&#x11000E;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00eb}\u{2609}\u{1f689}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>p</mi></math></foreignObject></defs></svg>",
			"<script>const z=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><samp>raw</samp></textarea><title>c</title><noembed><span>z</span></noembed>",
			"<area href=\"/a?a=1&amp;b=2\" title=\"open&#x22",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave670_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6700_0670;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD80F;&#xDC0F;&#xDFFF;&#x11000F;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ec}\u{260a}\u{1f68a}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>o</mi></math></foreignObject></defs></svg>",
			"<script>const aa=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><var>raw</var></textarea><title>d</title><noembed><span>aa</span></noembed>",
			"<col span=\"2\" title=\"open&#x22",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave676_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6760_0676;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave682_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6820_0682;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave688_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6880_0688;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave694_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x6940_0694;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave700_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7000_0700;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave706_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7060_0706;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave712_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7120_0712;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave718_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7180_0718;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave724_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7240_0724;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave730_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7300_0730;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave736_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7360_0736;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave742_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7420_0742;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave748_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7480_0748;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave754_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7540_0754;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave760_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7600_0760;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave766_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7660_0766;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave772_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7720_0772;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave778_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7780_0778;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave784_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7840_0784;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave790_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7900_0790;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave796_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x7960_0796;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave802_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8020_0802;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave808_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8080_0808;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave814_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8140_0814;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave820_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8200_0820;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave826_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8260_0826;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave832_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8320_0832;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave838_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8380_0838;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave844_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8440_0844;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave850_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8500_0850;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave856_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8560_0856;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave862_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8620_0862;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave868_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8680_0868;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave874_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8740_0874;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave880_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8800_0880;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave886_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8860_0886;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave892_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8920_0892;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave898_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x8980_0898;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave904_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9040_0904;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave910_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9100_0910;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave916_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9160_0916;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave922_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9220_0922;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave928_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9280_0928;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave934_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9340_0934;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave940_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9400_0940;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave946_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9460_0946;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave952_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9520_0952;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave958_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9580_0958;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave964_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9640_0964;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave969_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9690_0969;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave975_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9750_0975;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave981_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9810_0981;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave987_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9870_0987;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave993_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9930_0993;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave999_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x9990_0999;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1005_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1005_1005;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1011_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1011_1011;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1017_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1017_1017;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1023_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1023_1023;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1029_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1029_1029;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1035_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1035_1035;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1041_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1041_1041;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1047_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1047_1047;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1053_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1053_1053;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1059_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1059_1059;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1064_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1064_1064;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1070_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1070_1070;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1076_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1076_1076;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1082_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1082_1082;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1088_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1088_1088;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1094_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1094_1094;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1100_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1100_1100;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1106_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1106_1106;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1112_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1112_1112;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1118_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1118_1118;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1124_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1124_1124;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1130_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1130_1130;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1136_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1136_1136;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1142_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1142_1142;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1148_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1148_1148;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1155_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1155_1155;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1160_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1160_1160;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1167_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1167_1167;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1173_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1173_1173;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1179_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1179_1179;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1185_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1185_1185;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1192_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1192_1192;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1198_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1198_1198;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1204_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1204_1204;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1210_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1210_1210;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1216_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1216_1216;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1222_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1222_1222;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1228_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1228_1228;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1234_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1234_1234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1240_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1240_1240;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1246_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1246_1246;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1251_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1251_1251;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1256_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1256_1256;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1261_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1261_1261;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1266_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1266_1266;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1271_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1271_1271;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1276_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1276_1276;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1281_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1281_1281;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1286_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1286_1286;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1291_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1291_1291;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1294_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1294_1294;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1300_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1300_1300;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1306_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1306_1306;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><div><section><p><span>deep</span></p></section></div></main></article>",
			"<div data-e=\"&#xD810;&#xDC10;&#xDFFF;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-f=\"\u{00ed}\u{260b}\u{1f68b}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s\"></slot></template><details open><summary>m</summary></details>",
			"<svg><defs><foreignObject><math><mi>n</mi></math></foreignObject></defs></svg>",
			"<script>const ab=\"</script><style></style>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><cite>raw</cite></textarea><title>e</title><noembed><span>ab</span></noembed>",
			"<wbr title=\"open&#x22",
			"</tfoot",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1312_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1312_1312;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><header><div><nav><ul><li>item</li></ul></nav></div></header></aside>",
			"<div data-g=\"&#xD820;&#xDC20;&#xDFFE;&#x110020;&amp;&lt;&gt;&quot;&apos;\" data-h=\"\u{00f6}\u{260e}\u{1f68c}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"t\"></slot></template><dialog open><form method=\"dialog\"></form></dialog>",
			"<svg><g><foreignObject><math><mo>+</mo></math></foreignObject></g></svg>",
			"<script>let cd=\"</script><style></style>\";</script><style>a{content:\"</style>\"}</style>",
			"<textarea><b>raw</b></textarea><title>t</title><noframes><div>cd</div></noframes>",
			"<img alt=\"open&#x27",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1316_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1316_1316;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><section><div><article><h2><span>head</span></h2></article></div></section></footer>",
			"<div data-i=\"&#xD830;&#xDC30;&#xDFFD;&#x110030;&amp;&lt;&gt;&quot;&apos;\" data-j=\"\u{00e9}\u{2609}\u{1f68d}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"u\"></slot></template><details><summary>u</summary></details>",
			"<svg><symbol><foreignObject><math><mi>x</mi></math></foreignObject></symbol></svg>",
			"<script>var ef=\"</script><style></style>\";</script><style>p{content:\"</style>\"}</style>",
			"<textarea><i>raw</i></textarea><title>u</title><noscript><span>ef</span></noscript>",
			"<input value=\"open&#x22",
			"</thead",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1322_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1322_1322;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><div><figure><figcaption><em>cap</em></figcaption></figure></div></aside></main>",
			"<div data-k=\"&#xD840;&#xDC40;&#xDFFC;&#x110040;&amp;&lt;&gt;&quot;&apos;\" data-l=\"\u{00fa}\u{260d}\u{1f68e}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"v\"></slot></template><dialog><form method=\"get\"></form></dialog>",
			"<svg><clipPath><foreignObject><math><mn>42</mn></math></foreignObject></clipPath></svg>",
			"<script>const gh=\"</script><style></style>\";</script><style>b{content:\"</style>\"}</style>",
			"<textarea><u>raw</u></textarea><title>v</title><noembed><p>gh</p></noembed>",
			"<a href=\"open&#x27",
			"</table",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1328_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1328_1328;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><div><details><summary><strong>sum</strong></summary></details></div></article></section>",
			"<div data-m=\"&#xD850;&#xDC50;&#xDFFB;&#x110050;&amp;&lt;&gt;&quot;&apos;\" data-n=\"\u{00ea}\u{2611}\u{1f68f}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"w\"></slot></template><fieldset><legend>w</legend></fieldset>",
			"<svg><mask><foreignObject><math><mi>z</mi></math></foreignObject></mask></svg>",
			"<script>let ij=\"</script><style></style>\";</script><style>h1{content:\"</style>\"}</style>",
			"<textarea><s>raw</s></textarea><title>w</title><noframes><span>ij</span></noframes>",
			"<link href=\"open&#x22",
			"</colgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1334_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1334_1334;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><nav><div><menu><li><button>go</button></li></menu></div></nav></header>",
			"<div data-o=\"&#xD860;&#xDC60;&#xDFFA;&#x110060;&amp;&lt;&gt;&quot;&apos;\" data-p=\"\u{00ee}\u{2612}\u{1f690}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"x\"></slot></template><select><option selected>x</option></select>",
			"<svg><pattern><foreignObject><math><mi>y</mi></math></foreignObject></pattern></svg>",
			"<script>var kl=\"</script><style></style>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><q>raw</q></textarea><title>x</title><noscript><p>kl</p></noscript>",
			"<meta content=\"open&#x27",
			"</caption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1340_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1340_1340;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><div><hgroup><h1>title</h1><p>sub</p></hgroup></div></header></article>",
			"<div data-q=\"&#xD870;&#xDC70;&#xDFF9;&#x110070;&amp;&lt;&gt;&quot;&apos;\" data-r=\"\u{00fc}\u{2613}\u{1f691}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"y\"></slot></template><details open><summary>y</summary></details>",
			"<svg><filter><foreignObject><math><mi>w</mi></math></foreignObject></filter></svg>",
			"<script>const mn=\"</script><style></style>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><small>raw</small></textarea><title>y</title><noembed><i>mn</i></noembed>",
			"<source src=\"open&#x22",
			"</colgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1346_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1346_1346;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><nav><div><dl><dt>term</dt><dd>def</dd></dl></div></nav></footer>",
			"<div data-s=\"&#xD880;&#xDC80;&#xDFF8;&#x110080;&amp;&lt;&gt;&quot;&apos;\" data-t=\"\u{00eb}\u{2614}\u{1f692}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"z\"></slot></template><output>ok</output>",
			"<svg><marker><foreignObject><math><mi>v</mi></math></foreignObject></marker></svg>",
			"<script>let op=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><mark>raw</mark></textarea><title>z</title><noframes><div>op</div></noframes>",
			"<track src=\"open&#x27",
			"</optgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1352_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1352_1352;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><div><picture><source srcset=\"a.avif\" type=\"image/avif\"><img src=\"a.jpg\" alt=\"a\"></picture></div></section></main>",
			"<div data-u=\"&#xD890;&#xDC90;&#xDFF7;&#x110090;&amp;&lt;&gt;&quot;&apos;\" data-v=\"\u{00ec}\u{2615}\u{1f693}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s2\"></slot></template><meter value=\"0.6\">60%</meter>",
			"<svg><linearGradient><foreignObject><math><mi>t</mi></math></foreignObject></linearGradient></svg>",
			"<script>const qr=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><time>raw</time></textarea><title>z2</title><noembed><b>qr</b></noembed>",
			"<embed src=\"open&#x22",
			"</datalist",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1358_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1358_1358;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><article><div><ruby>base<rp>(</rp><rt>ann</rt><rp>)</rp></ruby></div></article></aside>",
			"<div data-w=\"&#xD8A0;&#xDCA0;&#xDFF6;&#x1100A0;&amp;&lt;&gt;&quot;&apos;\" data-x=\"\u{00ed}\u{2616}\u{1f694}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s3\"></slot></template><progress value=\"30\" max=\"100\">30%</progress>",
			"<svg><radialGradient><foreignObject><math><mi>s</mi></math></foreignObject></radialGradient></svg>",
			"<script>let st=\"</script><style></style>\";</script><style>rt{content:\"</style>\"}</style>",
			"<textarea><kbd>raw</kbd></textarea><title>z3</title><noframes><em>st</em></noframes>",
			"<param name=\"open&#x27",
			"</fieldset",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1364_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1364_1364;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><main><div><canvas width=\"300\" height=\"150\">fallback</canvas></div></main></section>",
			"<div data-y=\"&#xD8B0;&#xDCB0;&#xDFF5;&#x1100B0;&amp;&lt;&gt;&quot;&apos;\" data-z=\"\u{00ee}\u{2617}\u{1f695}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s4\"></slot></template><data value=\"42\">forty-two</data>",
			"<svg><stop offset=\"0%\"><foreignObject><math><mi>u</mi></math></foreignObject></stop></svg>",
			"<script>var uv=\"</script><style></style>\";</script><style>rp{content:\"</style>\"}</style>",
			"<textarea><var>raw</var></textarea><title>z4</title><noscript><u>uv</u></noscript>",
			"<object data=\"open&#x22",
			"</legend",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1370_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1370_1370;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><div><audio controls><source src=\"a.mp3\" type=\"audio/mpeg\"></audio></div></aside></article>",
			"<div data-a1=\"&#xD8C0;&#xDCC0;&#xDFF4;&#x1100C0;&amp;&lt;&gt;&quot;&apos;\" data-b1=\"\u{00ef}\u{2618}\u{1f696}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s5\"></slot></template><video width=\"320\" height=\"240\"></video>",
			"<svg><desc>d</desc><foreignObject><math><mi>v</mi></math></foreignObject></svg>",
			"<script>const wx=\"</script><style></style>\";</script><style>video{content:\"</style>\"}</style>",
			"<textarea><samp>raw</samp></textarea><title>z5</title><noembed><small>wx</small></noembed>",
			"<area alt=\"open&#x27",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1376_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1376_1376;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><footer id=\"f\"><div><address>home</address></div></footer></main>",
			"<div data-c1=\"&#xD8D0;&#xDCD0;&#xDFF3;&#x1100D0;&amp;&lt;&gt;&quot;&apos;\" data-d1=\"\u{00f4}\u{2619}\u{1f697}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s6\"></slot></template><meter min=\"0\" max=\"10\" value=\"7\">7</meter>",
			"<svg><title>svg</title><foreignObject><math><mi>q</mi></math></foreignObject></svg>",
			"<script>let yz=\"</script><style></style>\";</script><style>address{content:\"</style>\"}</style>",
			"<textarea><cite>raw2</cite></textarea><title>z6</title><noframes><mark>yz</mark></noframes>",
			"<keygen name=\"open&#x22",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1382_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1382_1382;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><section><div><kbd>Ctrl</kbd>+<kbd>K</kbd></div></section></header>",
			"<div data-e1=\"&#xD8E0;&#xDCE0;&#xDFF2;&#x1100E0;&amp;&lt;&gt;&quot;&apos;\" data-f1=\"\u{00f6}\u{261a}\u{1f698}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s7\"></slot></template><bdi>dir</bdi>",
			"<svg><g transform=\"scale(1)\"><foreignObject><math><mi>r</mi></math></foreignObject></g></svg>",
			"<script>const z1=\"</script><style></style>\";</script><style>bdi{content:\"</style>\"}</style>",
			"<textarea><code>raw3</code></textarea><title>z7</title><noembed><var>z1</var></noembed>",
			"<base href=\"open&#x27",
			"</address",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1388_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1388_1388;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><main><div><bdo dir=\"rtl\">abc</bdo></div></main></aside>",
			"<div data-g1=\"&#xD8F0;&#xDCF0;&#xDFF1;&#x1100F0;&amp;&lt;&gt;&quot;&apos;\" data-h1=\"\u{00fc}\u{261b}\u{1f699}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s8\"></slot></template><ruby>han<rt>kanji</rt></ruby>",
			"<svg><defs><filter id=\"f1\"><feGaussianBlur stdDeviation=\"2\"/></filter></defs></svg>",
			"<script>var z2=\"</script><style></style>\";</script><style>bdo{content:\"</style>\"}</style>",
			"<textarea><dfn>raw4</dfn></textarea><title>z8</title><noscript><kbd>z2</kbd></noscript>",
			"<col span=\"open&#x22",
			"</blockquote",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1394_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1394_1394;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><div><samp>ok</samp></div></nav></article>",
			"<div data-i1=\"&#xD900;&#xDD00;&#xDFF0;&#x110100;&amp;&lt;&gt;&quot;&apos;\" data-j1=\"\u{00fd}\u{261c}\u{1f69a}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s9\"></slot></template><wbr>word",
			"<svg><clipPath id=\"c1\"><rect width=\"10\" height=\"10\"/></clipPath></svg>",
			"<script>let z3=\"</script><style></style>\";</script><style>samp{content:\"</style>\"}</style>",
			"<textarea><mark>raw5</mark></textarea><title>z9</title><xmp><samp>z3</samp></xmp>",
			"<area alt=\"open&#x27",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1400_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1400_1400;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><details><summary><span><mark>hi</mark></span></summary></details></figure>",
			"<div data-k1=\"&#xD910;&#xDD10;&#xDFEF;&#x110110;&amp;&lt;&gt;&quot;&apos;\" data-l1=\"\u{00fe}\u{261d}\u{1f69b}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s10\"></slot></template><data value=\"1\">one</data>",
			"<svg><mask id=\"m1\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></mask></svg>",
			"<script>const z4=\"</script><style></style>\";</script><style>mark{content:\"</style>\"}</style>",
			"<textarea><cite>raw6</cite></textarea><title>z10</title><plaintext><cite>z4</cite>",
			"<embed src=\"open&#x22",
			"</fieldset",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1406_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1406_1406;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><form><span><time>2027</time></span></form></dialog></section>",
			"<div data-m1=\"&#xD920;&#xDD20;&#xDFEE;&#x110120;&amp;&lt;&gt;&quot;&apos;\" data-n1=\"\u{00ff}\u{261e}\u{1f69c}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s11\"></slot></template><meter value=\"0.5\">half</meter>",
			"<svg><pattern id=\"p1\" width=\"4\" height=\"4\"><path d=\"M0 0h4\"/></pattern></svg>",
			"<script>var z5=\"</script><style></style>\";</script><style>time{content:\"</style>\"}</style>",
			"<textarea><abbr>raw7</abbr></textarea><title>z11</title><iframe src=\"x\"><abbr>z5</abbr></iframe>",
			"<source src=\"open&#x27",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1412_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1412_1412;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><aside><span><progress value=\"70\" max=\"100\"></progress></span></aside></article></main>",
			"<div data-o1=\"&#xD930;&#xDD30;&#xDFED;&#x110130;&amp;&lt;&gt;&quot;&apos;\" data-p1=\"\u{00e4}\u{261f}\u{1f69d}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s12\"></slot></template><output for=\"a b\">42</output>",
			"<svg><linearGradient id=\"g1\"><stop offset=\"0%\"/></linearGradient></svg>",
			"<script>let z6=\"</script><style></style>\";</script><style>output{content:\"</style>\"}</style>",
			"<textarea><q>raw8</q></textarea><title>z12</title><noframes><q>z6</q></noframes>",
			"<track src=\"open&#x22",
			"</legend",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1418_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1418_1418;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><section><nav><span><del>old</del><ins>new</ins></span></nav></section></footer>",
			"<div data-q1=\"&#xD940;&#xDD40;&#xDFEC;&#x110140;&amp;&lt;&gt;&quot;&apos;\" data-r1=\"\u{00e5}\u{2620}\u{1f69e}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s13\"></slot></template><details><summary>more</summary></details>",
			"<svg><radialGradient id=\"rg1\"><stop offset=\"100%\"/></radialGradient></svg>",
			"<script>const z7=\"</script><style></style>\";</script><style>del{content:\"</style>\"}</style>",
			"<textarea><s>raw9</s></textarea><title>z13</title><noembed><s>z7</s></noembed>",
			"<param name=\"open&#x27",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1424_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1424_1424;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><main><section><span><kbd>Alt</kbd>+<kbd>F</kbd></span></section></main></header>",
			"<div data-s1=\"&#xD950;&#xDD50;&#xDFEB;&#x110150;&amp;&lt;&gt;&quot;&apos;\" data-t1=\"\u{00e6}\u{2621}\u{1f69f}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s14\"></slot></template><picture><source srcset=\"a.webp\"/></picture>",
			"<svg><symbol id=\"sy1\"><path d=\"M1 1h2\"/></symbol></svg>",
			"<script>var z8=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw10</small></textarea><title>z14</title><noscript><small>z8</small></noscript>",
			"<link rel=\"open&#x22",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1430_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1430_1430;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><header><article><span><bdi>rtl</bdi></span></article></header></aside>",
			"<div data-u1=\"&#xD960;&#xDD60;&#xDFEA;&#x110160;&amp;&lt;&gt;&quot;&apos;\" data-v1=\"\u{00e7}\u{2622}\u{1f6a0}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s15\"></slot></template><ruby>a<rt>b</rt></ruby>",
			"<svg><marker id=\"mk1\"><path d=\"M0 0L4 2\"/></marker></svg>",
			"<script>let z9=\"</script><style></style>\";</script><style>bdi{content:\"</style>\"}</style>",
			"<textarea><dfn>raw11</dfn></textarea><title>z15</title><xmp><dfn>z9</dfn></xmp>",
			"<meta name=\"open&#x27",
			"</address",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1435_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1435_1435;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><figcaption><span><bdo dir=\"ltr\">xyz</bdo></span></figcaption></figure></article>",
			"<div data-w1=\"&#xD970;&#xDD70;&#xDFE9;&#x110170;&amp;&lt;&gt;&quot;&apos;\" data-x1=\"\u{00e8}\u{2623}\u{1f6a1}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s16\"></slot></template><dialog><form method=\"dialog\"></form></dialog>",
			"<svg><use href=\"#sy1\"/><text x=\"1\" y=\"2\">hi</text></svg>",
			"<script>var z10=\"</script><style></style>\";</script><style>bdo{content:\"</style>\"}</style>",
			"<textarea><var>raw12</var></textarea><title>z16</title><plaintext><var>z10</var>",
			"<wbr data-a=\"open&#x22",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1441_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1441_1441;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details><summary><span><samp>ok</samp></span></summary></details></main>",
			"<div data-y1=\"&#xD980;&#xDD80;&#xDFE8;&#x110180;&amp;&lt;&gt;&quot;&apos;\" data-z1=\"\u{00e9}\u{2624}\u{1f6a2}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s17\"></slot></template><meter min=\"0\" max=\"10\" value=\"7\">7</meter>",
			"<svg><defs><clipPath id=\"cp2\"><circle cx=\"4\" cy=\"4\" r=\"3\"/></clipPath></defs></svg>",
			"<script>const z11=\"</script><style></style>\";</script><style>samp{content:\"</style>\"}</style>",
			"<textarea><cite>raw13</cite></textarea><title>z17</title><iframe src=\"y\"><cite>z11</cite></iframe>",
			"<base target=\"open&#x27",
			"</blockquote",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1447_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1447_1447;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><nav><span><time datetime=\"2027-01-01\">now</time></span></nav></article></section>",
			"<div data-a2=\"&#xD990;&#xDD90;&#xDFE7;&#x110190;&amp;&lt;&gt;&quot;&apos;\" data-b2=\"\u{00ea}\u{2625}\u{1f6a3}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s18\"></slot></template><output>99</output>",
			"<svg><g><rect x=\"0\" y=\"0\" width=\"5\" height=\"5\"/><circle cx=\"2\" cy=\"2\" r=\"1\"/></g></svg>",
			"<script>var z12=\"</script><style></style>\";</script><style>time{content:\"</style>\"}</style>",
			"<textarea><abbr>raw14</abbr></textarea><title>z18</title><noframes><abbr>z12</abbr></noframes>",
			"<col span=\"open&#x22",
			"</fieldset",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1453_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1453_1453;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><figure><section><span><mark>hit</mark></span></section></figure></header>",
			"<div data-c2=\"&#xD9A0;&#xDDA0;&#xDFE6;&#x1101A0;&amp;&lt;&gt;&quot;&apos;\" data-d2=\"\u{00eb}\u{2626}\u{1f6a4}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s19\"></slot></template><progress value=\"3\" max=\"5\"></progress>",
			"<svg><defs><filter id=\"fl2\"><feOffset dx=\"1\" dy=\"2\"/></filter></defs></svg>",
			"<script>let z13=\"</script><style></style>\";</script><style>mark{content:\"</style>\"}</style>",
			"<textarea><q>raw15</q></textarea><title>z19</title><noembed><q>z13</q></noembed>",
			"<area alt=\"open&#x27",
			"</legend",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1459_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1459_1459;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><aside><dialog open><span><del>x</del><ins>y</ins></span></dialog></aside></footer>",
			"<div data-e2=\"&#xD9B0;&#xDDB0;&#xDFE5;&#x1101B0;&amp;&lt;&gt;&quot;&apos;\" data-f2=\"\u{00ec}\u{2627}\u{1f6a5}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s20\"></slot></template><data value=\"20\">twenty</data>",
			"<svg><defs><linearGradient id=\"lg2\"><stop offset=\"50%\"/></linearGradient></defs></svg>",
			"<script>var z14=\"</script><style></style>\";</script><style>del{content:\"</style>\"}</style>",
			"<textarea><s>raw16</s></textarea><title>z20</title><noscript><s>z14</s></noscript>",
			"<embed src=\"open&#x22",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1465_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1465_1465;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>P</kbd></span></details></article></main>",
			"<div data-g2=\"&#xD9C0;&#xDDC0;&#xDFE4;&#x1101C0;&amp;&lt;&gt;&quot;&apos;\" data-h2=\"\u{00ed}\u{2628}\u{1f6a6}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s21\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg2\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z15=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw17</small></textarea><title>z21</title><xmp><small>z15</small></xmp>",
			"<param value=\"open&#x27",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1471_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1471_1471;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>R</kbd></span></details></article></main>",
			"<div data-g3=\"&#xD9C1;&#xDDC1;&#xDFE5;&#x1101C1;&amp;&lt;&gt;&quot;&apos;\" data-h3=\"\u{00ee}\u{2629}\u{1f6a7}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s22\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg3\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z16=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw18</small></textarea><title>z22</title><xmp><small>z16</small></xmp>",
			"<param value=\"open&#x28",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1477_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1477_1477;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>S</kbd></span></details></article></main>",
			"<div data-g4=\"&#xD9C2;&#xDDC2;&#xDFE6;&#x1101C2;&amp;&lt;&gt;&quot;&apos;\" data-h4=\"\u{00ef}\u{262a}\u{1f6a8}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s23\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg4\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z17=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw19</small></textarea><title>z23</title><xmp><small>z17</small></xmp>",
			"<param value=\"open&#x29",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1483_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1483_1483;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>T</kbd></span></details></article></main>",
			"<div data-g5=\"&#xD9C3;&#xDDC3;&#xDFE7;&#x1101C3;&amp;&lt;&gt;&quot;&apos;\" data-h5=\"\u{00f0}\u{262b}\u{1f6a9}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s24\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg5\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z18=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw20</small></textarea><title>z24</title><xmp><small>z18</small></xmp>",
			"<param value=\"open&#x2a",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1489_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1489_1489;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>V</kbd></span></details></article></main>",
			"<div data-g6=\"&#xD9C4;&#xDDC4;&#xDFE8;&#x1101C4;&amp;&lt;&gt;&quot;&apos;\" data-h6=\"\u{00f1}\u{262c}\u{1f6aa}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s25\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg6\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z19=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw21</small></textarea><title>z25</title><xmp><small>z19</small></xmp>",
			"<param value=\"open&#x2b",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1496_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1496_1496;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>W</kbd></span></details></article></main>",
			"<div data-g7=\"&#xD9C5;&#xDDC5;&#xDFE9;&#x1101C5;&amp;&lt;&gt;&quot;&apos;\" data-h7=\"\u{00f2}\u{262d}\u{1f6ab}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s26\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg7\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z20=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw22</small></textarea><title>z26</title><xmp><small>z20</small></xmp>",
			"<param value=\"open&#x2c",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1502_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1502_1502;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>X</kbd></span></details></article></main>",
			"<div data-g8=\"&#xD9C6;&#xDDC6;&#xDFEA;&#x1101C6;&amp;&lt;&gt;&quot;&apos;\" data-h8=\"\u{00f3}\u{262e}\u{1f6ac}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s27\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg8\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z21=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw23</small></textarea><title>z27</title><xmp><small>z21</small></xmp>",
			"<param value=\"open&#x2d",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1508_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1508_1508;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>Y</kbd></span></details></article></main>",
			"<div data-g9=\"&#xD9C7;&#xDDC7;&#xDFEB;&#x1101C7;&amp;&lt;&gt;&quot;&apos;\" data-h9=\"\u{00f4}\u{262f}\u{1f6ad}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s28\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg9\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z22=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw24</small></textarea><title>z28</title><xmp><small>z22</small></xmp>",
			"<param value=\"open&#x2e",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1514_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1514_1514;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>Z</kbd></span></details></article></main>",
			"<div data-g10=\"&#xD9C8;&#xDDC8;&#xDFEC;&#x1101C8;&amp;&lt;&gt;&quot;&apos;\" data-h10=\"\u{00f5}\u{2630}\u{1f6ae}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s29\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg10\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z23=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw25</small></textarea><title>z29</title><xmp><small>z23</small></xmp>",
			"<param value=\"open&#x2f",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1520_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1520_1520;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>0</kbd></span></details></article></main>",
			"<div data-g11=\"&#xD9C9;&#xDDC9;&#xDFED;&#x1101C9;&amp;&lt;&gt;&quot;&apos;\" data-h11=\"\u{00f6}\u{2631}\u{1f6af}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s30\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg11\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z24=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw26</small></textarea><title>z30</title><xmp><small>z24</small></xmp>",
			"<param value=\"open&#x30",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1526_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1526_1526;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>1</kbd></span></details></article></main>",
			"<div data-g12=\"&#xD9CA;&#xDDCA;&#xDFEE;&#x1101CA;&amp;&lt;&gt;&quot;&apos;\" data-h12=\"\u{00f7}\u{2632}\u{1f6b0}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s31\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg12\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z25=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw27</small></textarea><title>z31</title><xmp><small>z25</small></xmp>",
			"<param value=\"open&#x31",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1532_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1532_1532;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><details><span><kbd>Ctrl</kbd>+<kbd>2</kbd></span></details></article></main>",
			"<div data-g13=\"&#xD9CB;&#xDDCB;&#xDFEF;&#x1101CB;&amp;&lt;&gt;&quot;&apos;\" data-h13=\"\u{00f8}\u{2633}\u{1f6b1}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s32\"></slot></template><picture><img alt=\"pic\"/></picture>",
			"<svg><defs><radialGradient id=\"rg13\"><stop offset=\"0%\"/></radialGradient></defs></svg>",
			"<script>const z26=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw28</small></textarea><title>z32</title><xmp><small>z26</small></xmp>",
			"<param value=\"open&#x32",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1538_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1538_1538;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><details><summary><kbd>Alt</kbd>+<kbd>8</kbd></summary></details></section></main>",
			"<div data-g14=\"&#xD9CC;&#xDDCC;&#xDFF0;&#x1101CC;&amp;&lt;&gt;&quot;&apos;\" data-h14=\"\u{00f9}\u{2634}\u{1f6b2}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s38\"></slot></template><picture><source type=\"image/avif\"/></picture>",
			"<svg><defs><linearGradient id=\"lg14\"><stop offset=\"100%\"/></linearGradient></defs></svg>",
			"<script>const z27=\"</script><style></style>\";</script><style>samp{content:\"</style>\"}</style>",
			"<textarea><small>raw29</small></textarea><title>z38</title><xmp><small>z27</small></xmp>",
			"<param value=\"open&#x38",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1544_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1544_1544;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><details><summary><kbd>Shift</kbd>+<kbd>4</kbd></summary></details></aside></main>",
			"<div data-g15=\"&#xD9CD;&#xDDCD;&#xDFF1;&#x1101CD;&amp;&lt;&gt;&quot;&apos;\" data-h15=\"\u{00fa}\u{2635}\u{1f6b3}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s44\"></slot></template><picture><source type=\"image/webp\"/></picture>",
			"<svg><defs><filter id=\"f15\"><feGaussianBlur stdDeviation=\"2\"/></filter></defs></svg>",
			"<script>const z28=\"</script><style></style>\";</script><style>code{content:\"</style>\"}</style>",
			"<textarea><small>raw30</small></textarea><title>z44</title><xmp><small>z28</small></xmp>",
			"<param value=\"open&#x44",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1550_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1550_1550;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><figcaption><kbd>Meta</kbd>+<kbd>0</kbd></figcaption></figure></main>",
			"<div data-g16=\"&#xD9CE;&#xDDCE;&#xDFF2;&#x1101CE;&amp;&lt;&gt;&quot;&apos;\" data-h16=\"\u{00fb}\u{2636}\u{1f6b4}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s50\"></slot></template><picture><source type=\"image/jxl\"/></picture>",
			"<svg><defs><clipPath id=\"cp16\"><rect width=\"10\" height=\"10\"/></clipPath></defs></svg>",
			"<script>const z29=\"</script><style></style>\";</script><style>pre{content:\"</style>\"}</style>",
			"<textarea><small>raw31</small></textarea><title>z50</title><xmp><small>z29</small></xmp>",
			"<param value=\"open&#x50",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1556_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1556_1556;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><menu><li><kbd>Esc</kbd>+<kbd>6</kbd></li></menu></nav></main>",
			"<div data-g17=\"&#xD9CF;&#xDDCF;&#xDFF3;&#x1101CF;&amp;&lt;&gt;&quot;&apos;\" data-h17=\"\u{00fc}\u{2637}\u{1f6b5}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s56\"></slot></template><picture><source type=\"image/png\"/></picture>",
			"<svg><defs><mask id=\"mk17\"><rect width=\"8\" height=\"8\" fill=\"white\"/></mask></defs></svg>",
			"<script>const z30=\"</script><style></style>\";</script><style>mark{content:\"</style>\"}</style>",
			"<textarea><small>raw32</small></textarea><title>z56</title><xmp><small>z30</small></xmp>",
			"<param value=\"open&#x56",
			"</menu",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1562_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1562_1562;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><nav><ul><li><kbd>Tab</kbd>+<kbd>2</kbd></li></ul></nav></header></main>",
			"<div data-g18=\"&#xD9D0;&#xDDD0;&#xDFF4;&#x1101D0;&amp;&lt;&gt;&quot;&apos;\" data-h18=\"\u{00fd}\u{2638}\u{1f6b6}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s62\"></slot></template><picture><source type=\"image/svg+xml\"/></picture>",
			"<svg><defs><pattern id=\"pt18\" width=\"4\" height=\"4\"><circle r=\"1\"/></pattern></defs></svg>",
			"<script>const z31=\"</script><style></style>\";</script><style>span{content:\"</style>\"}</style>",
			"<textarea><small>raw33</small></textarea><title>z62</title><xmp><small>z31</small></xmp>",
			"<param value=\"open&#x62",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1568_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1568_1568;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><footer><address><p><kbd>Home</kbd>+<kbd>8</kbd></p></address></footer></main>",
			"<div data-g19=\"&#xD9D1;&#xDDD1;&#xDFF5;&#x1101D1;&amp;&lt;&gt;&quot;&apos;\" data-h19=\"\u{00fe}\u{2639}\u{1f6b7}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s68\"></slot></template><picture><source type=\"image/jxl\"/></picture>",
			"<svg><defs><marker id=\"mr19\" markerWidth=\"6\" markerHeight=\"6\"><path d=\"M0 0L6 3L0 6Z\"/></marker></defs></svg>",
			"<script>const z32=\"</script><style></style>\";</script><style>abbr{content:\"</style>\"}</style>",
			"<textarea><small>raw34</small></textarea><title>z68</title><xmp><small>z32</small></xmp>",
			"<param value=\"open&#x68",
			"</address",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1574_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1574_1574;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><hgroup><h1>Title</h1><p><kbd>End</kbd>+<kbd>4</kbd></p></hgroup></article></main>",
			"<div data-g20=\"&#xD9D2;&#xDDD2;&#xDFF6;&#x1101D2;&amp;&lt;&gt;&quot;&apos;\" data-h20=\"\u{00ff}\u{263a}\u{1f6b8}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s74\"></slot></template><picture><source type=\"image/heif\"/></picture>",
			"<svg><defs><symbol id=\"sy20\" viewBox=\"0 0 16 16\"><path d=\"M2 2h12v12H2z\"/></symbol></defs></svg>",
			"<script>const z33=\"</script><style></style>\";</script><style>cite{content:\"</style>\"}</style>",
			"<textarea><small>raw35</small></textarea><title>z74</title><xmp><small>z33</small></xmp>",
			"<param value=\"open&#x74",
			"</hgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1580_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1580_1580;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><dialog open><form method=\"dialog\"><button><kbd>Enter</kbd></button></form></dialog></section></main>",
			"<div data-g21=\"&#xD9D3;&#xDDD3;&#xDFF7;&#x1101D3;&amp;&lt;&gt;&quot;&apos;\" data-h21=\"\u{0100}\u{263b}\u{1f6b9}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s80\"></slot></template><picture><source type=\"image/bmp\"/></picture>",
			"<svg><defs><use href=\"#sy20\" width=\"12\" height=\"12\"/></defs></svg>",
			"<script>const z34=\"</script><style></style>\";</script><style>dfn{content:\"</style>\"}</style>",
			"<textarea><small>raw36</small></textarea><title>z80</title><xmp><small>z34</small></xmp>",
			"<param value=\"open&#x80",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1586_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1586_1586;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><table><thead><tr><th><kbd>PgUp</kbd></th></tr></thead><tbody><tr><td><kbd>6</kbd></td></tr></tbody></table></section></main>",
			"<div data-g22=\"&#xD9D4;&#xDDD4;&#xDFF8;&#x1101D4;&amp;&lt;&gt;&quot;&apos;\" data-h22=\"\u{0101}\u{263c}\u{1f6ba}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s86\"></slot></template><picture><source type=\"image/tiff\"/></picture>",
			"<svg><defs><linearGradient id=\"lg22\"><stop offset=\"50%\" stop-color=\"#0f0\"/></linearGradient></defs></svg>",
			"<script>const z35=\"</script><style></style>\";</script><style>em{content:\"</style>\"}</style>",
			"<textarea><small>raw37</small></textarea><title>z86</title><xmp><small>z35</small></xmp>",
			"<param value=\"open&#x86",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1592_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1592_1592;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><dl><dt><kbd>PgDn</kbd></dt><dd><span>7</span></dd></dl></section></main>",
			"<div data-g23=\"&#xD9D5;&#xDDD5;&#xDFF9;&#x1101D5;&amp;&lt;&gt;&quot;&apos;\" data-h23=\"\u{0102}\u{263d}\u{1f6bb}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s92\"></slot></template><picture><source type=\"image/ico\"/></picture>",
			"<svg><defs><radialGradient id=\"rg23\"><stop offset=\"90%\" stop-color=\"#00f\"/></radialGradient></defs></svg>",
			"<script>const z36=\"</script><style></style>\";</script><style>q{content:\"</style>\"}</style>",
			"<textarea><small>raw38</small></textarea><title>z92</title><xmp><small>z36</small></xmp>",
			"<param value=\"open&#x92",
			"</dl",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1598_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1598_1598;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><fieldset><legend>Group</legend><label for=\"i98\">X</label><input id=\"i98\"/></fieldset></section></main>",
			"<div data-g24=\"&#xD9D6;&#xDDD6;&#xDFFA;&#x1101D6;&amp;&lt;&gt;&quot;&apos;\" data-h24=\"\u{0103}\u{263e}\u{1f6bc}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s98\"></slot></template><picture><source type=\"image/webp\"/></picture>",
			"<svg><defs><filter id=\"f24\"><feColorMatrix type=\"saturate\" values=\"0.5\"/></filter></defs></svg>",
			"<script>const z37=\"</script><style></style>\";</script><style>dfn{content:\"</style>\"}</style>",
			"<textarea><small>raw39</small></textarea><title>z98</title><xmp><small>z37</small></xmp>",
			"<param value=\"open&#x98",
			"</fieldset",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1604_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1604_1604;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><select multiple><optgroup label=\"G\"><option selected>A</option><option>B</option></optgroup></select></section></main>",
			"<div data-g25=\"&#xD9D7;&#xDDD7;&#xDFFB;&#x1101D7;&amp;&lt;&gt;&quot;&apos;\" data-h25=\"\u{0104}\u{263f}\u{1f6bd}\"></div>",
			"<template shadowrootmode=\"closed\"><slot name=\"s104\"></slot></template><picture><source type=\"image/avif\"/></picture>",
			"<svg><defs><pattern id=\"pt25\" width=\"8\" height=\"8\"><rect width=\"4\" height=\"4\"/></pattern></defs></svg>",
			"<script>const z38=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<textarea><small>raw40</small></textarea><title>z104</title><xmp><small>z38</small></xmp>",
			"<param value=\"open&#x104",
			"</optgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1610_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1610_1610;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><progress value=\"0.5\" max=\"1\">50%</progress><meter value=\"0.7\">70%</meter></section></main>",
			"<div data-g26=\"&#xD9D8;&#xDDD8;&#xDFFC;&#x1101D8;&amp;&lt;&gt;&quot;&apos;\" data-h26=\"\u{0105}\u{2640}\u{1f6be}\"></div>",
			"<template shadowrootmode=\"open\"><slot name=\"s110\"></slot></template><picture><source type=\"image/jpeg\"/></picture>",
			"<svg><defs><clipPath id=\"cp26\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></clipPath></defs></svg>",
			"<script>const z39=\"</script><style></style>\";</script><style>samp{content:\"</style>\"}</style>",
			"<textarea><small>raw41</small></textarea><title>z110</title><xmp><small>z39</small></xmp>",
			"<param value=\"open&#x110",
			"</progress",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1616_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1616_1616;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s116\"></slot></template></section></main>",
			"<div data-g27=\"&#xD9D9;&#xDDD9;&#xDFFD;&#x1101D9;&amp;&lt;&gt;&quot;&apos;\" data-h27=\"\u{0106}\u{2641}\u{1f6bf}\"></div>",
			"<input/><button>OK</button><br/><img alt=\"i116\"/><a href=\"#a116\">link</a>",
			"<svg><defs><mask id=\"mk27\"><circle cx=\"6\" cy=\"6\" r=\"5\" fill=\"white\"/></mask></defs></svg>",
			"<script>const z40=\"</script><style></style>\";</script><style>code{content:\"</style>\"}</style>",
			"<textarea><small>raw42</small></textarea><title>z116</title><xmp><small>z40</small></xmp>",
			"<param value=\"open&#x116",
			"</template",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1622_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1622_1622;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s122\"></slot></template></header></article>",
			"<span data-m31=\"&#xD800;&#xDC00;&#xDFFF;&#x110000;&amp;&lt;&gt;&quot;&apos;\" data-n31=\"\u{00df}\u{2605}\u{1f680}\"></span>",
			"<hr/><label>Go</label><meta charset=\"utf-8\"/><source src=\"s122.webm\"/><link rel=\"icon\" href=\"#i122\"/>",
			"<svg><defs><clipPath id=\"cp31\"><rect x=\"2\" y=\"2\" width=\"8\" height=\"8\"/></clipPath></defs></svg>",
			"<script>const q22=\"</script><textarea></textarea>\";</script><style>b{content:\"</style>\"}</style>",
			"<textarea><em>raw22</em></textarea><title>t122</title><noembed><em>q22</em></noembed>",
			"<embed src=\"open&#x122",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1628_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1628_1628;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><nav><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s128\"></slot></template></nav></aside>",
			"<p data-p37=\"&#xD83D;&#xDE80;&#xDFFE;&#x110001;&amp;&lt;&gt;&quot;&apos;\" data-q37=\"\u{00e9}\u{2602}\u{1f30d}\"></p>",
			"<wbr/><output>42</output><col/><track kind=\"captions\" src=\"t128.vtt\"/><area shape=\"rect\" href=\"#r128\"/>",
			"<svg><defs><filter id=\"fl37\"><feGaussianBlur stdDeviation=\"2\"/></filter></defs></svg>",
			"<script>const r28=\"</script><noframes></noframes>\";</script><style>i{content:\"</style>\"}</style>",
			"<textarea><strong>raw28</strong></textarea><title>t128</title><xmp><strong>r28</strong></xmp>",
			"<img srcset=\"open&#x128",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1634_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1634_1634;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><figure><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s134\"></slot></template></figure></section>",
			"<div data-r43=\"&#xD801;&#xDC37;&#xDFFF;&#x110002;&amp;&lt;&gt;&quot;&apos;\" data-s43=\"\u{00f1}\u{2615}\u{1f525}\"></div>",
			"<area/><meter value=\"0.5\">50%</meter><base href=\"https://example.test/\"/><keygen/><menuitem label=\"m134\"/>",
			"<svg><defs><pattern id=\"pt43\" width=\"4\" height=\"4\"><path d=\"M0 0h4v4H0z\"/></pattern></defs></svg>",
			"<script>const s34=\"</script><xmp></xmp>\";</script><style>u{content:\"</style>\"}</style>",
			"<textarea><mark>raw34</mark></textarea><title>t134</title><iframe srcdoc=\"<p>i34</p>\"></iframe>",
			"<object data=\"open&#x134",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1640_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1640_1640;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details><summary>Sum</summary><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s140\"></slot></template></details></main>",
			"<div data-t49=\"&#xD83C;&#xDF0D;&#xDFFD;&#x110003;&amp;&lt;&gt;&quot;&apos;\" data-u49=\"\u{00f6}\u{260e}\u{1f389}\"></div>",
			"<br/><progress value=\"0.7\" max=\"1\">70%</progress><link rel=\"preload\" href=\"p140.js\"/><input type=\"range\"/><hr/>",
			"<svg><defs><linearGradient id=\"lg49\"><stop offset=\"0%\"/><stop offset=\"100%\"/></linearGradient></defs></svg>",
			"<script>const t40=\"</script><noembed></noembed>\";</script><style>s{content:\"</style>\"}</style>",
			"<textarea><kbd>raw40</kbd></textarea><title>t140</title><noframes><kbd>t40</kbd></noframes>",
			"<source srcset=\"open&#x140",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1646_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1646_1646;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><section><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s146\"></slot></template></section></article>",
			"<span data-v55=\"&#xD83D;&#xDE00;&#xDFFE;&#x110004;&amp;&lt;&gt;&quot;&apos;\" data-w55=\"\u{00fc}\u{2665}\u{1f600}\"></span>",
			"<embed/><dialog open><p>d146</p></dialog><link rel=\"stylesheet\" href=\"s146.css\"/><input type=\"color\"/><col/>",
			"<svg><defs><radialGradient id=\"rg55\"><stop offset=\"0%\"/><stop offset=\"100%\"/></radialGradient></defs></svg>",
			"<script>const u46=\"</script><title></title>\";</script><style>em{content:\"</style>\"}</style>",
			"<textarea><code>raw46</code></textarea><title>t146</title><xmp><code>u46</code></xmp>",
			"<video poster=\"open&#x146",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1652_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1652_1652;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s152\"></slot></template></nav></header>",
			"<p data-x61=\"&#xD83D;&#xDE0E;&#xDFFF;&#x110005;&amp;&lt;&gt;&quot;&apos;\" data-y61=\"\u{00e4}\u{2600}\u{1f60e}\"></p>",
			"<track/><output>99</output><link rel=\"icon\" href=\"f152.ico\"/><input type=\"date\"/><wbr/>",
			"<svg><defs><marker id=\"mk61\" markerWidth=\"6\" markerHeight=\"6\"><circle cx=\"3\" cy=\"3\" r=\"2\"/></marker></defs></svg>",
			"<script>const v52=\"</script><textarea></textarea>\";</script><style>span{content:\"</style>\"}</style>",
			"<textarea><samp>raw52</samp></textarea><title>t152</title><noembed><samp>v52</samp></noembed>",
			"<audio src=\"open&#x152",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1658_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1658_1658;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s158\"></slot></template></aside></main>",
			"<div data-z67=\"&#xD83D;&#xDE1C;&#xDFFE;&#x110006;&amp;&lt;&gt;&quot;&apos;\" data-a67=\"\u{00e7}\u{2601}\u{1f61c}\"></div>",
			"<hr/><meter value=\"0.3\">30%</meter><meta name=\"viewport\" content=\"width=device-width\"/><input type=\"email\"/><br/>",
			"<svg><defs><symbol id=\"sy67\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></symbol></defs></svg>",
			"<script>const w58=\"</script><noframes></noframes>\";</script><style>a{content:\"</style>\"}</style>",
			"<textarea><var>raw58</var></textarea><title>t158</title><xmp><var>w58</var></xmp>",
			"<iframe src=\"open&#x158",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1664_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1664_1664;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s164\"></slot></template></article></section>",
			"<span data-b73=\"&#xD83E;&#xDD16;&#xDFFF;&#x110007;&amp;&lt;&gt;&quot;&apos;\" data-c73=\"\u{00e5}\u{2603}\u{1f916}\"></span>",
			"<col/><progress value=\"0.2\" max=\"1\">20%</progress><link rel=\"preload\" as=\"style\" href=\"c164.css\"/><input type=\"time\"/><wbr/>",
			"<svg><defs><textPath href=\"#tp73\">hi</textPath><path id=\"tp73\" d=\"M0 0h10\"/></defs></svg>",
			"<script>const x64=\"</script><style></style>\";</script><style>b{content:\"</style>\"}</style>",
			"<textarea><cite>raw64</cite></textarea><title>t164</title><noframes><cite>x64</cite></noframes>",
			"<picture><source srcset=\"open&#x164",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1670_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1670_1670;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s170\"></slot></template></header></aside>",
			"<p data-d79=\"&#xD83F;&#xDC00;&#xDFFE;&#x110008;&amp;&lt;&gt;&quot;&apos;\" data-e79=\"\u{00ea}\u{2606}\u{1f681}\"></p>",
			"<input type=\"number\" min=\"0\" max=\"10\"/><label>Num</label><meta charset=\"utf-8\"/><source src=\"a170.mp4\"/><area/>",
			"<svg><defs><mask id=\"ms79\"><rect width=\"8\" height=\"8\" fill=\"white\"/></mask></defs></svg>",
			"<script>const y70=\"</script><xmp></xmp>\";</script><style>p{content:\"</style>\"}</style>",
			"<textarea><del>raw70</del></textarea><title>t170</title><noembed><del>y70</del></noembed>",
			"<script src=\"open&#x170",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1676_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1676_1676;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><details><summary>Info</summary><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s176\"></slot></template></details></article>",
			"<div data-f85=\"&#xD83D;&#xDE82;&#xDFFD;&#x110009;&amp;&lt;&gt;&quot;&apos;\" data-g85=\"\u{00eb}\u{260b}\u{1f682}\"></div>",
			"<embed/><button type=\"reset\">R</button><base href=\"https://a.test/\"/><input type=\"url\"/><hr/>",
			"<svg><defs><ellipse cx=\"5\" cy=\"4\" rx=\"4\" ry=\"3\" fill=\"none\"/></defs></svg>",
			"<script>const z76=\"</script><noframes></noframes>\";</script><style>h1{content:\"</style>\"}</style>",
			"<textarea><small>raw76</small></textarea><title>t176</title><iframe srcdoc=\"<b>i76</b>\"></iframe>",
			"<object data=\"open&#x176",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1682_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1682_1682;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><figcaption>Cap</figcaption><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s182\"></slot></template></figure>",
			"<span data-h91=\"&#xD83D;&#xDE02;&#xDFFF;&#x11000A;&amp;&lt;&gt;&quot;&apos;\" data-j91=\"\u{00ec}\u{260d}\u{1f602}\"></span>",
			"<area/><meter value=\"0.8\">80%</meter><link rel=\"alternate\" href=\"a182.xml\"/><input type=\"search\"/><br/>",
			"<svg><defs><polygon points=\"0,0 10,0 5,10\" fill=\"blue\"/></defs></svg>",
			"<script>const a82=\"</script><textarea></textarea>\";</script><style>div{content:\"</style>\"}</style>",
			"<textarea><q>raw82</q></textarea><title>t182</title><noframes><q>a82</q></noframes>",
			"<embed type=\"text/plain\" src=\"open&#x182",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1688_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1688_1688;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s188\"></slot></template></section></main>",
			"<div data-k97=\"&#xD83D;&#xDE09;&#xDFFE;&#x11000B;&amp;&lt;&gt;&quot;&apos;\" data-l97=\"\u{00ed}\u{260f}\u{1f609}\"></div>",
			"<hr/><output>77</output><meta name=\"description\" content=\"d188\"/><input type=\"tel\"/><wbr/>",
			"<svg><defs><polyline points=\"0,5 5,0 10,5\" stroke=\"black\"/></defs></svg>",
			"<script>const b88=\"</script><noembed></noembed>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><abbr>raw88</abbr></textarea><title>t188</title><xmp><abbr>b88</abbr></xmp>",
			"<source type=\"video/mp4\" src=\"open&#x188",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1694_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1694_1694;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s194\"></slot></template></aside></article>",
			"<span data-m103=\"&#xD83D;&#xDE18;&#xDFFF;&#x11000C;&amp;&lt;&gt;&quot;&apos;\" data-n103=\"\u{00ee}\u{2611}\u{1f618}\"></span>",
			"<col/><progress value=\"0.9\" max=\"1\">90%</progress><link rel=\"canonical\" href=\"https://b.test/\"/><input type=\"week\"/><wbr/>",
			"<svg><defs><line x1=\"0\" y1=\"0\" x2=\"10\" y2=\"10\" stroke=\"red\"/></defs></svg>",
			"<script>const c94=\"</script><style></style>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><dfn>raw94</dfn></textarea><title>t194</title><noembed><dfn>c94</dfn></noembed>",
			"<track kind=\"subtitles\" src=\"open&#x194",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1700_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1700_1700;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s200\"></slot></template></header></section>",
			"<div data-p109=\"&#xD83D;&#xDE20;&#xDFFE;&#x11000D;&amp;&lt;&gt;&quot;&apos;\" data-q109=\"\u{00ef}\u{2612}\u{1f620}\"></div>",
			"<br/><progress value=\"0.4\" max=\"1\">40%</progress><link rel=\"dns-prefetch\" href=\"https://c.test\"/><input type=\"month\"/><hr/>",
			"<svg><defs><circle cx=\"5\" cy=\"5\" r=\"4\" stroke=\"green\" fill=\"none\"/></defs></svg>",
			"<script>const d100=\"</script><noframes></noframes>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><kbd>raw100</kbd></textarea><title>t200</title><xmp><kbd>d100</kbd></xmp>",
			"<link rel=\"icon\" href=\"open&#x200",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1706_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1706_1706;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s206\"></slot></template></figure></article>",
			"<span data-r115=\"&#xD83D;&#xDE22;&#xDFFE;&#x11000E;&amp;&lt;&gt;&quot;&apos;\" data-s115=\"\u{00f0}\u{2614}\u{1f622}\"></span>",
			"<embed/><button type=\"button\">B</button><base href=\"https://d.test/\"/><input type=\"range\"/><col/>",
			"<svg><defs><rect x=\"1\" y=\"1\" width=\"8\" height=\"8\" rx=\"2\" fill=\"purple\"/></defs></svg>",
			"<script>const e106=\"</script><textarea></textarea>\";</script><style>table{content:\"</style>\"}</style>",
			"<textarea><mark>raw106</mark></textarea><title>t206</title><noembed><mark>e106</mark></noembed>",
			"<img alt=\"open&#x206",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1712_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1712_1712;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details><summary>Det</summary><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s212\"></slot></template></details></main>",
			"<div data-t121=\"&#xD83D;&#xDE24;&#xDFFF;&#x11000F;&amp;&lt;&gt;&quot;&apos;\" data-u121=\"\u{00f1}\u{2616}\u{1f624}\"></div>",
			"<area/><output>12</output><meta name=\"robots\" content=\"noindex\"/><input type=\"time\"/><br/>",
			"<svg><defs><path d=\"M0 0 L10 10 Z\" fill=\"none\" stroke=\"cyan\"/></defs></svg>",
			"<script>const f112=\"</script><noembed></noembed>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><time>raw112</time></textarea><title>t212</title><iframe srcdoc=\"<i>i112</i>\"></iframe>",
			"<input type=\"text\" value=\"open&#x212",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1718_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1718_1718;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><figure><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s218\"></slot></template></figure></section>",
			"<span data-v127=\"&#xD83D;&#xDE26;&#xDFFE;&#x110010;&amp;&lt;&gt;&quot;&apos;\" data-w127=\"\u{00f2}\u{2618}\u{1f626}\"></span>",
			"<hr/><meter value=\"0.55\">55%</meter><link rel=\"stylesheet\" href=\"s218.css\"/><input type=\"color\"/><wbr/>",
			"<svg><defs><ellipse cx=\"6\" cy=\"5\" rx=\"5\" ry=\"3\" stroke=\"orange\" fill=\"none\"/></defs></svg>",
			"<script>const g118=\"</script><noframes></noframes>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw118</samp></textarea><title>t218</title><xmp><samp>g118</samp></xmp>",
			"<a href=\"open&#x218",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1724_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1724_1724;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s224\"></slot></template></header></article>",
			"<div data-x133=\"&#xD83D;&#xDE28;&#xDFFF;&#x110011;&amp;&lt;&gt;&quot;&apos;\" data-y133=\"\u{00f3}\u{2619}\u{1f628}\"></div>",
			"<br/><output>24</output><meta name=\"theme-color\" content=\"#112233\"/><input type=\"date\"/><col/>",
			"<svg><defs><circle cx=\"4\" cy=\"4\" r=\"3\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const h124=\"</script><style></style>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><var>raw124</var></textarea><title>t224</title><noframes><var>h124</var></noframes>",
			"<area shape=\"rect\" href=\"open&#x224",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1730_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1730_1730;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s230\"></slot></template></aside></main>",
			"<span data-z139=\"&#xD83D;&#xDE2A;&#xDFFE;&#x110012;&amp;&lt;&gt;&quot;&apos;\" data-a139=\"\u{00f4}\u{261a}\u{1f62a}\"></span>",
			"<hr/><progress value=\"0.65\" max=\"1\">65%</progress><link rel=\"modulepreload\" href=\"m230.js\"/><input type=\"password\"/><br/>",
			"<svg><defs><polygon points=\"0,0 8,0 4,8\" fill=\"teal\"/></defs></svg>",
			"<script>const j130=\"</script><xmp></xmp>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><cite>raw130</cite></textarea><title>t230</title><noembed><cite>j130</cite></noembed>",
			"<iframe srcdoc=\"open&#x230",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1736_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1736_1736;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s236\"></slot></template></article></section>",
			"<div data-b145=\"&#xD83D;&#xDE2C;&#xDFFF;&#x110013;&amp;&lt;&gt;&quot;&apos;\" data-c145=\"\u{00f5}\u{261b}\u{1f62c}\"></div>",
			"<col/><meter value=\"0.75\">75%</meter><meta name=\"author\" content=\"a236\"/><input type=\"checkbox\"/><wbr/>",
			"<svg><defs><polyline points=\"0,2 4,8 8,2\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const k136=\"</script><textarea></textarea>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><del>raw136</del></textarea><title>t236</title><xmp><del>k136</del></xmp>",
			"<object data=\"open&#x236",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1742_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1742_1742;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><details><summary>Sum</summary><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s242\"></slot></template></details></aside>",
			"<span data-d151=\"&#xD83D;&#xDE2E;&#xDFFE;&#x110014;&amp;&lt;&gt;&quot;&apos;\" data-e151=\"\u{00f6}\u{261c}\u{1f62e}\"></span>",
			"<area/><output>42</output><link rel=\"preconnect\" href=\"https://e.test\"/><input type=\"radio\"/><hr/>",
			"<svg><defs><line x1=\"1\" y1=\"2\" x2=\"9\" y2=\"8\" stroke=\"maroon\"/></defs></svg>",
			"<script>const m142=\"</script><noframes></noframes>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><small>raw142</small></textarea><title>t242</title><iframe srcdoc=\"<b>i142</b>\"></iframe>",
			"<track kind=\"captions\" src=\"open&#x242",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1748_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1748_1748;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><figcaption>Fig</figcaption><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s248\"></slot></template></figure>",
			"<div data-f157=\"&#xD83D;&#xDE30;&#xDFFF;&#x110015;&amp;&lt;&gt;&quot;&apos;\" data-g157=\"\u{00f7}\u{261d}\u{1f630}\"></div>",
			"<embed/><button type=\"submit\">S</button><base href=\"https://f.test/\"/><input type=\"file\"/><wbr/>",
			"<svg><defs><ellipse cx=\"7\" cy=\"4\" rx=\"6\" ry=\"2\" stroke=\"lime\" fill=\"none\"/></defs></svg>",
			"<script>const n148=\"</script><noembed></noembed>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><q>raw148</q></textarea><title>t248</title><xmp><q>n148</q></xmp>",
			"<script src=\"open&#x248",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1754_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1754_1754;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s254\"></slot></template></section></main>",
			"<span data-h163=\"&#xD83D;&#xDE32;&#xDFFE;&#x110016;&amp;&lt;&gt;&quot;&apos;\" data-j163=\"\u{00f8}\u{261e}\u{1f632}\"></span>",
			"<hr/><progress value=\"0.85\" max=\"1\">85%</progress><link rel=\"prefetch\" href=\"p254.json\"/><input type=\"tel\"/><br/>",
			"<svg><defs><rect x=\"2\" y=\"2\" width=\"6\" height=\"6\" rx=\"1\" fill=\"coral\"/></defs></svg>",
			"<script>const p154=\"</script><style></style>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><abbr>raw154</abbr></textarea><title>t254</title><noframes><abbr>p154</abbr></noframes>",
			"<source type=\"audio/ogg\" src=\"open&#x254",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1760_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1760_1760;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s260\"></slot></template></aside></article>",
			"<div data-k169=\"&#xD83D;&#xDE34;&#xDFFF;&#x110017;&amp;&lt;&gt;&quot;&apos;\" data-l169=\"\u{00f9}\u{261f}\u{1f634}\"></div>",
			"<br/><output>60</output><meta name=\"viewport\" content=\"initial-scale=1\"/><input type=\"url\"/><col/>",
			"<svg><defs><circle cx=\"6\" cy=\"6\" r=\"5\" stroke=\"indigo\" fill=\"none\"/></defs></svg>",
			"<script>const q160=\"</script><noframes></noframes>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><dfn>raw160</dfn></textarea><title>t260</title><noembed><dfn>q160</dfn></noembed>",
			"<embed type=\"image/svg+xml\" src=\"open&#x260",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1766_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1766_1766;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><details><summary>More</summary><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s266\"></slot></template></details></section>",
			"<span data-m175=\"&#xD83D;&#xDE36;&#xDFFE;&#x110018;&amp;&lt;&gt;&quot;&apos;\" data-n175=\"\u{00fa}\u{2620}\u{1f636}\"></span>",
			"<col/><meter value=\"0.95\">95%</meter><link rel=\"icon\" href=\"f266.ico\"/><input type=\"range\"/><wbr/>",
			"<svg><defs><polygon points=\"0,0 12,0 6,12\" fill=\"gold\"/></defs></svg>",
			"<script>const r166=\"</script><textarea></textarea>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><kbd>raw166</kbd></textarea><title>t266</title><xmp><kbd>r166</kbd></xmp>",
			"<link rel=\"manifest\" href=\"open&#x266",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1772_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1772_1772;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s272\"></slot></template></figure></article>",
			"<div data-p181=\"&#xD83D;&#xDE38;&#xDFFF;&#x110019;&amp;&lt;&gt;&quot;&apos;\" data-q181=\"\u{00fb}\u{2621}\u{1f638}\"></div>",
			"<hr/><output>72</output><link rel=\"preload\" as=\"font\" href=\"f272.woff2\"/><input type=\"week\"/><br/>",
			"<svg><defs><polyline points=\"0,4 6,0 12,4\" stroke=\"silver\" fill=\"none\"/></defs></svg>",
			"<script>const s172=\"</script><noembed></noembed>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><mark>raw172</mark></textarea><title>t272</title><noframes><mark>s172</mark></noframes>",
			"<img alt=\"open&#x272",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1778_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1778_1778;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details><summary>Item</summary><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s278\"></slot></template></details></main>",
			"<span data-r187=\"&#xD83D;&#xDE3A;&#xDFFE;&#x11001A;&amp;&lt;&gt;&quot;&apos;\" data-s187=\"\u{00fc}\u{2622}\u{1f63a}\"></span>",
			"<area/><meter value=\"0.15\">15%</meter><link rel=\"stylesheet\" href=\"s278.css\"/><input type=\"month\"/><wbr/>",
			"<svg><defs><ellipse cx=\"8\" cy=\"6\" rx=\"7\" ry=\"4\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const t178=\"</script><noframes></noframes>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><time>raw178</time></textarea><title>t278</title><xmp><time>t178</time></xmp>",
			"<input type=\"email\" value=\"open&#x278",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1784_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1784_1784;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><figcaption>Img</figcaption><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s284\"></slot></template></figure>",
			"<div data-t193=\"&#xD83D;&#xDE3C;&#xDFFF;&#x11001B;&amp;&lt;&gt;&quot;&apos;\" data-u193=\"\u{00fd}\u{2623}\u{1f63c}\"></div>",
			"<embed/><output>84</output><meta name=\"description\" content=\"d284\"/><input type=\"time\"/><col/>",
			"<svg><defs><path d=\"M0 0 L8 8 Z\" fill=\"none\" stroke=\"plum\"/></defs></svg>",
			"<script>const u184=\"</script><style></style>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><samp>raw184</samp></textarea><title>t284</title><noembed><samp>u184</samp></noembed>",
			"<a href=\"open&#x284",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1790_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1790_1790;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s290\"></slot></template></aside></main>",
			"<span data-v199=\"&#xD83D;&#xDE3E;&#xDFFE;&#x11001C;&amp;&lt;&gt;&quot;&apos;\" data-w199=\"\u{00fe}\u{2624}\u{1f63e}\"></span>",
			"<hr/><meter value=\"0.25\">25%</meter><link rel=\"canonical\" href=\"https://f.test/\"/><input type=\"color\"/><br/>",
			"<svg><defs><line x1=\"0\" y1=\"4\" x2=\"12\" y2=\"4\" stroke=\"salmon\"/></defs></svg>",
			"<script>const v190=\"</script><noframes></noframes>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><var>raw190</var></textarea><title>t290</title><xmp><var>v190</var></xmp>",
			"<iframe src=\"open&#x290",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1796_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1796_1796;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s296\"></slot></template></article></section>",
			"<div data-x205=\"&#xD83D;&#xDE40;&#xDFFF;&#x11001D;&amp;&lt;&gt;&quot;&apos;\" data-y205=\"\u{00ff}\u{2625}\u{1f640}\"></div>",
			"<br/><progress value=\"0.35\" max=\"1\">35%</progress><link rel=\"dns-prefetch\" href=\"https://g.test\"/><input type=\"number\"/><col/>",
			"<svg><defs><circle cx=\"7\" cy=\"7\" r=\"6\" stroke=\"violet\" fill=\"none\"/></defs></svg>",
			"<script>const w196=\"</script><xmp></xmp>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><cite>raw196</cite></textarea><title>t296</title><noembed><cite>w196</cite></noembed>",
			"<picture><source srcset=\"open&#x296",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1802_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1802_1802;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s302\"></slot></template></header></article>",
			"<span data-z211=\"&#xD83D;&#xDE42;&#xDFFE;&#x11001E;&amp;&lt;&gt;&quot;&apos;\" data-a211=\"\u{00e0}\u{2626}\u{1f642}\"></span>",
			"<area/><output>102</output><meta name=\"robots\" content=\"follow\"/><input type=\"search\"/><wbr/>",
			"<svg><defs><ellipse cx=\"9\" cy=\"5\" rx=\"8\" ry=\"3\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const x202=\"</script><noframes></noframes>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><del>raw202</del></textarea><title>t302</title><iframe srcdoc=\"<b>i202</b>\"></iframe>",
			"<object data=\"open&#x302",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1808_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1808_1808;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s308\"></slot></template></aside></main>",
			"<div data-b217=\"&#xD83D;&#xDE43;&#xDFFD;&#x11001F;&amp;&lt;&gt;&quot;&apos;\" data-c217=\"\u{00e1}\u{2627}\u{1f643}\"></div>",
			"<base href=\"https://h.test/\"/><meter value=\"0.6\" max=\"1\">60%</meter><embed type=\"image/svg+xml\"/><input type=\"range\"/><hr/>",
			"<svg><defs><polygon points=\"1,2 3,4 5,6\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const y208=\"</script><plaintext></plaintext>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><ins>raw208</ins></textarea><title>t308</title><noembed><ins>w208</ins></noembed>",
			"<figure><img srcset=\"open&#x308",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1814_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1814_1814;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><footer><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s314\"></slot></template></footer></nav>",
			"<p data-d223=\"&#xD83D;&#xDE44;&#xDFFC;&#x110020;&amp;&lt;&gt;&quot;&apos;\" data-e223=\"\u{00e2}\u{2628}\u{1f644}\"></p>",
			"<track kind=\"subtitles\"/><dialog open>ok</dialog><link rel=\"preload\" as=\"style\" href=\"https://j.test/a.css\"/><input type=\"tel\"/><param name=\"p\" value=\"1\"/>",
			"<svg><defs><polyline points=\"2,1 4,3 6,5\" stroke=\"lime\" fill=\"none\"/></defs></svg>",
			"<script>const z214=\"</script><xmp></xmp>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><mark>raw214</mark></textarea><title>t314</title><iframe srcdoc=\"<i>i214</i>\"></iframe>",
			"<video><source src=\"open&#x314",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1820_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1820_1820;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s320\"></slot></template></summary></details>",
			"<div data-f229=\"&#xD83D;&#xDE45;&#xDFFB;&#x110021;&amp;&lt;&gt;&quot;&apos;\" data-g229=\"\u{00e3}\u{2629}\u{1f645}\"></div>",
			"<wbr/><progress value=\"0.8\" max=\"1\">80%</progress><link rel=\"modulepreload\" href=\"https://k.test/m.js\"/><input type=\"url\"/><source/>",
			"<svg><defs><path d=\"M0 0 L10 10 Z\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const a220=\"</script><noframes></noframes>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><kbd>raw220</kbd></textarea><title>t320</title><noembed><kbd>w220</kbd></noembed>",
			"<audio><source src=\"open&#x320",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1826_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1826_1826;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s326\"></slot></template></header></section>",
			"<span data-h235=\"&#xD83D;&#xDE46;&#xDFFA;&#x110022;&amp;&lt;&gt;&quot;&apos;\" data-j235=\"\u{00e4}\u{262a}\u{1f646}\"></span>",
			"<area/><output>126</output><link rel=\"stylesheet\" href=\"https://m.test/b.css\"/><input type=\"week\"/><col/>",
			"<svg><defs><rect x=\"1\" y=\"1\" width=\"9\" height=\"7\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const b226=\"</script><plaintext></plaintext>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw226</samp></textarea><title>t326</title><iframe srcdoc=\"<b>i226</b>\"></iframe>",
			"<picture><source srcset=\"open&#x326",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1832_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1832_1832;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><main><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s332\"></slot></template></main></article>",
			"<div data-k241=\"&#xD83D;&#xDE47;&#xDFF9;&#x110023;&amp;&lt;&gt;&quot;&apos;\" data-m241=\"\u{00e5}\u{262b}\u{1f647}\"></div>",
			"<br/><meter value=\"0.2\" max=\"1\">20%</meter><meta name=\"theme-color\" content=\"#123456\"/><input type=\"time\"/><hr/>",
			"<svg><defs><line x1=\"0\" y1=\"0\" x2=\"12\" y2=\"12\" stroke=\"plum\"/></defs></svg>",
			"<script>const c232=\"</script><xmp></xmp>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><small>raw232</small></textarea><title>t332</title><noembed><small>w232</small></noembed>",
			"<figure><img srcset=\"open&#x332",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1838_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1838_1838;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><footer><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s338\"></slot></template></footer></main>",
			"<p data-n247=\"&#xD83D;&#xDE48;&#xDFF8;&#x110024;&amp;&lt;&gt;&quot;&apos;\" data-p247=\"\u{00e6}\u{262c}\u{1f648}\"></p>",
			"<track kind=\"captions\"/><dialog>closed</dialog><link rel=\"icon\" href=\"https://n.test/i.png\"/><input type=\"month\"/><embed type=\"application/pdf\"/>",
			"<svg><defs><circle cx=\"4\" cy=\"4\" r=\"3\" stroke=\"maroon\" fill=\"none\"/></defs></svg>",
			"<script>const d238=\"</script><noframes></noframes>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><sub>raw238</sub></textarea><title>t338</title><iframe srcdoc=\"<u>i238</u>\"></iframe>",
			"<video><source src=\"open&#x338",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1844_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1844_1844;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s344\"></slot></template></aside></details>",
			"<div data-q253=\"&#xD83D;&#xDE49;&#xDFF7;&#x110025;&amp;&lt;&gt;&quot;&apos;\" data-r253=\"\u{00e7}\u{262d}\u{1f649}\"></div>",
			"<wbr/><progress value=\"0.55\" max=\"1\">55%</progress><link rel=\"canonical\" href=\"https://p.test/c\"/><input type=\"color\"/><source/>",
			"<svg><defs><ellipse cx=\"6\" cy=\"4\" rx=\"5\" ry=\"2\" stroke=\"coral\" fill=\"none\"/></defs></svg>",
			"<script>const e244=\"</script><plaintext></plaintext>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><var>raw244</var></textarea><title>t344</title><noembed><var>w244</var></noembed>",
			"<audio><source src=\"open&#x344",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1850_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1850_1850;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><section><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s350\"></slot></template></section></nav>",
			"<span data-s259=\"&#xD83D;&#xDE50;&#xDFF6;&#x110026;&amp;&lt;&gt;&quot;&apos;\" data-t259=\"\u{00e8}\u{262e}\u{1f650}\"></span>",
			"<area/><output>150</output><meta name=\"description\" content=\"w1850\"/><input type=\"email\"/><col/>",
			"<svg><defs><polygon points=\"0,0 8,4 4,8\" stroke=\"crimson\" fill=\"none\"/></defs></svg>",
			"<script>const f250=\"</script><noframes></noframes>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><kbd>raw250</kbd></textarea><title>t350</title><iframe srcdoc=\"<b>i250</b>\"></iframe>",
			"<object data=\"open&#x350",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1856_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1856_1856;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s356\"></slot></template></aside></article>",
			"<div data-u265=\"&#xD83D;&#xDE51;&#xDFF5;&#x110027;&amp;&lt;&gt;&quot;&apos;\" data-v265=\"\u{00e9}\u{262f}\u{1f651}\"></div>",
			"<br/><meter value=\"0.9\" max=\"1\">90%</meter><link rel=\"alternate\" href=\"https://q.test/rss\"/><input type=\"password\"/><wbr/>",
			"<svg><defs><polyline points=\"0,5 5,0 10,5\" stroke=\"indigo\" fill=\"none\"/></defs></svg>",
			"<script>const g256=\"</script><xmp></xmp>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><cite>raw256</cite></textarea><title>t356</title><noembed><cite>w256</cite></noembed>",
			"<picture><source srcset=\"open&#x356",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1862_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1862_1862;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s362\"></slot></template></header></section>",
			"<span data-w271=\"&#xD83D;&#xDE52;&#xDFF4;&#x110028;&amp;&lt;&gt;&quot;&apos;\" data-x271=\"\u{00ea}\u{2630}\u{1f652}\"></span>",
			"<area/><output>162</output><link rel=\"dns-prefetch\" href=\"https://r.test\"/><input type=\"date\"/><hr/>",
			"<svg><defs><path d=\"M1 1 L9 1 L5 9 Z\" stroke=\"sienna\" fill=\"none\"/></defs></svg>",
			"<script>const h262=\"</script><noframes></noframes>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><del>raw262</del></textarea><title>t362</title><iframe srcdoc=\"<i>i262</i>\"></iframe>",
			"<figure><img srcset=\"open&#x362",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1868_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1868_1868;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s368\"></slot></template></article></main>",
			"<div data-y277=\"&#xD83D;&#xDE53;&#xDFF3;&#x110029;&amp;&lt;&gt;&quot;&apos;\" data-z277=\"\u{00eb}\u{2631}\u{1f653}\"></div>",
			"<base href=\"https://s.test/\"/><progress value=\"0.4\" max=\"1\">40%</progress><embed type=\"image/png\"/><input type=\"number\"/><col/>",
			"<svg><defs><circle cx=\"5\" cy=\"5\" r=\"4\" stroke=\"tan\" fill=\"none\"/></defs></svg>",
			"<script>const j268=\"</script><plaintext></plaintext>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><ins>raw268</ins></textarea><title>t368</title><noembed><ins>w268</ins></noembed>",
			"<video><source src=\"open&#x368",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1874_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1874_1874;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><footer><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s374\"></slot></template></footer></nav>",
			"<p data-a283=\"&#xD83D;&#xDE54;&#xDFF2;&#x11002A;&amp;&lt;&gt;&quot;&apos;\" data-b283=\"\u{00ec}\u{2632}\u{1f654}\"></p>",
			"<track kind=\"descriptions\"/><dialog open>ok</dialog><link rel=\"preload\" as=\"font\" href=\"https://t.test/f.woff2\"/><input type=\"search\"/><param name=\"q\" value=\"2\"/>",
			"<svg><defs><rect x=\"2\" y=\"2\" width=\"6\" height=\"8\" stroke=\"khaki\" fill=\"none\"/></defs></svg>",
			"<script>const k274=\"</script><xmp></xmp>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><mark>raw274</mark></textarea><title>t374</title><iframe srcdoc=\"<b>i274</b>\"></iframe>",
			"<audio><source src=\"open&#x374",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1880_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1880_1880;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s380\"></slot></template></summary></details>",
			"<div data-c289=\"&#xD83D;&#xDE55;&#xDFF1;&#x11002B;&amp;&lt;&gt;&quot;&apos;\" data-d289=\"\u{00ed}\u{2633}\u{1f655}\"></div>",
			"<wbr/><progress value=\"0.65\" max=\"1\">65%</progress><link rel=\"stylesheet\" href=\"https://u.test/s.css\"/><input type=\"tel\"/><source/>",
			"<svg><defs><ellipse cx=\"8\" cy=\"3\" rx=\"7\" ry=\"2\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const m280=\"</script><noframes></noframes>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw280</samp></textarea><title>t380</title><noembed><samp>w280</samp></noembed>",
			"<picture><source srcset=\"open&#x380",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1886_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1886_1886;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s386\"></slot></template></aside></article>",
			"<span data-e295=\"&#xD83D;&#xDE56;&#xDFF0;&#x11002C;&amp;&lt;&gt;&quot;&apos;\" data-f295=\"\u{00ee}\u{2634}\u{1f656}\"></span>",
			"<area/><output>186</output><meta name=\"robots\" content=\"noindex\"/><input type=\"range\"/><wbr/>",
			"<svg><defs><polygon points=\"2,2 8,2 5,8\" stroke=\"wheat\" fill=\"none\"/></defs></svg>",
			"<script>const n286=\"</script><plaintext></plaintext>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><kbd>raw286</kbd></textarea><title>t386</title><iframe srcdoc=\"<i>i286</i>\"></iframe>",
			"<object data=\"open&#x386",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1892_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1892_1892;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s392\"></slot></template></figure></main>",
			"<p data-g296=\"&#xD83D;&#xDE57;&#xDFEF;&#x11002D;&amp;&lt;&gt;&quot;&apos;\" data-h296=\"\u{00ef}\u{2635}\u{1f657}\"></p>",
			"<br/><meter value=\"0.42\" min=\"0\" max=\"1\">42%</meter><link rel=\"preload\" href=\"https://u.test/p.js\"/><input type=\"url\"/><embed/>",
			"<svg><defs><polyline points=\"1,1 5,4 9,1\" stroke=\"coral\" fill=\"none\"/></defs></svg>",
			"<script>const p292=\"</script><xmp></xmp>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><var>raw292</var></textarea><title>t392</title><iframe srcdoc=\"<b>b292</b>\"></iframe>",
			"<audio src=\"open&#x392",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1898_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1898_1898;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s398\"></slot></template></header></section>",
			"<div data-j297=\"&#xD83D;&#xDE58;&#xDFEE;&#x11002E;&amp;&lt;&gt;&quot;&apos;\" data-k297=\"\u{00f0}\u{2636}\u{1f658}\"></div>",
			"<hr/><meter value=\"0.78\" min=\"0\" max=\"1\">78%</meter><link rel=\"modulepreload\" href=\"https://u.test/m.js\"/><input type=\"email\"/><track/>",
			"<svg><defs><line x1=\"0\" y1=\"0\" x2=\"12\" y2=\"6\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const q298=\"</script><listing></listing>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><code>raw298</code></textarea><title>t398</title><iframe srcdoc=\"<em>e298</em>\"></iframe>",
			"<video poster=\"open&#x398",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1904_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1904_1904;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><summary><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s404\"></slot></template></summary></details>",
			"<span data-m298=\"&#xD83D;&#xDE59;&#xDFED;&#x11002F;&amp;&lt;&gt;&quot;&apos;\" data-n298=\"\u{00f1}\u{2637}\u{1f659}\"></span>",
			"<img/><progress value=\"0.19\" max=\"1\">19%</progress><link rel=\"icon\" href=\"https://u.test/i.ico\"/><input type=\"search\"/><col/>",
			"<svg><defs><rect x=\"1\" y=\"2\" width=\"10\" height=\"8\" stroke=\"plum\" fill=\"none\"/></defs></svg>",
			"<script>const r304=\"</script><noembed></noembed>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><pre>raw304</pre></textarea><title>t404</title><iframe srcdoc=\"<u>u304</u>\"></iframe>",
			"<iframe src=\"open&#x404",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1910_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1910_1910;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog><form><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s410\"></slot></template></form></dialog>",
			"<p data-p299=\"&#xD83D;&#xDE5A;&#xDFEC;&#x110030;&amp;&lt;&gt;&quot;&apos;\" data-q299=\"\u{00f2}\u{2638}\u{1f65a}\"></p>",
			"<param/><progress value=\"0.88\" max=\"1\">88%</progress><link rel=\"canonical\" href=\"https://u.test/c\"/><input type=\"date\"/><wbr/>",
			"<svg><defs><circle cx=\"6\" cy=\"6\" r=\"4\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const s310=\"</script><noframes></noframes>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><small>raw310</small></textarea><title>t410</title><iframe srcdoc=\"<s>s310</s>\"></iframe>",
			"<embed src=\"open&#x410",
			"</form",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1916_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1916_1916;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s416\"></slot></template></nav></main>",
			"<div data-r300=\"&#xD83D;&#xDE5B;&#xDFEB;&#x110031;&amp;&lt;&gt;&quot;&apos;\" data-s300=\"\u{00f3}\u{2639}\u{1f65b}\"></div>",
			"<source/><progress value=\"0.53\" max=\"1\">53%</progress><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"time\"/><br/>",
			"<svg><defs><path d=\"M0 0 L8 4 L0 8 Z\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const t316=\"</script><plaintext></plaintext>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><mark>raw316</mark></textarea><title>t416</title><iframe srcdoc=\"<q>q316</q>\"></iframe>",
			"<object data=\"open&#x416",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1922_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1922_1922;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s422\"></slot></template></header></article>",
			"<span data-t301=\"&#xD83D;&#xDE5C;&#xDFEA;&#x110032;&amp;&lt;&gt;&quot;&apos;\" data-u301=\"\u{00f4}\u{263a}\u{1f65c}\"></span>",
			"<area/><meter value=\"0.31\" min=\"0\" max=\"1\">31%</meter><link rel=\"preconnect\" href=\"https://u.test\"/><input type=\"week\"/><hr/>",
			"<svg><defs><ellipse cx=\"5\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"lime\" fill=\"none\"/></defs></svg>",
			"<script>const u322=\"</script><xmp></xmp>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><cite>raw322</cite></textarea><title>t422</title><iframe srcdoc=\"<dfn>d322</dfn>\"></iframe>",
			"<audio src=\"open&#x422",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1928_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1928_1928;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s428\"></slot></template></aside></section>",
			"<p data-v302=\"&#xD83D;&#xDE5D;&#xDFE9;&#x110033;&amp;&lt;&gt;&quot;&apos;\" data-w302=\"\u{00f5}\u{263b}\u{1f65d}\"></p>",
			"<br/><output>228</output><link rel=\"preload\" href=\"https://u.test/f.woff2\"/><input type=\"month\"/><img/>",
			"<svg><defs><polygon points=\"0,0 10,0 5,9\" stroke=\"aqua\" fill=\"none\"/></defs></svg>",
			"<script>const v328=\"</script><listing></listing>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><abbr>raw328</abbr></textarea><title>t428</title><iframe srcdoc=\"<kbd>k328</kbd>\"></iframe>",
			"<video src=\"open&#x428",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1934_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1934_1934;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><figure><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s434\"></slot></template></figure></details>",
			"<div data-x303=\"&#xD83D;&#xDE5E;&#xDFE8;&#x110034;&amp;&lt;&gt;&quot;&apos;\" data-y303=\"\u{00f6}\u{263c}\u{1f65e}\"></div>",
			"<track/><output>234</output><link rel=\"alternate\" href=\"https://u.test/feed.xml\"/><input type=\"color\"/><param/>",
			"<svg><defs><polyline points=\"2,1 6,8 10,1\" stroke=\"pink\" fill=\"none\"/></defs></svg>",
			"<script>const w334=\"</script><noembed></noembed>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><samp>raw334</samp></textarea><title>t434</title><iframe srcdoc=\"<var>v334</var>\"></iframe>",
			"<iframe src=\"open&#x434",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1940_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1940_1940;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog><nav><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s440\"></slot></template></nav></dialog>",
			"<span data-z304=\"&#xD83D;&#xDE5F;&#xDFE7;&#x110035;&amp;&lt;&gt;&quot;&apos;\" data-a304=\"\u{00f7}\u{263d}\u{1f65f}\"></span>",
			"<col/><meter value=\"0.67\" min=\"0\" max=\"1\">67%</meter><link rel=\"stylesheet\" href=\"https://u.test/a.css\"/><input type=\"tel\"/><wbr/>",
			"<svg><defs><line x1=\"2\" y1=\"2\" x2=\"14\" y2=\"10\" stroke=\"gray\" fill=\"none\"/></defs></svg>",
			"<script>const x340=\"</script><noframes></noframes>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><code>raw340</code></textarea><title>t440</title><iframe srcdoc=\"<i>i340</i>\"></iframe>",
			"<embed src=\"open&#x440",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1946_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1946_1946;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s446\"></slot></template></aside></main>",
			"<p data-b305=\"&#xD83D;&#xDE60;&#xDFE6;&#x110036;&amp;&lt;&gt;&quot;&apos;\" data-c305=\"\u{00f8}\u{263e}\u{1f660}\"></p>",
			"<hr/><meter value=\"0.91\" min=\"0\" max=\"1\">91%</meter><link rel=\"modulepreload\" href=\"https://u.test/b.js\"/><input type=\"range\"/><source/>",
			"<svg><defs><rect x=\"3\" y=\"1\" width=\"9\" height=\"7\" stroke=\"cyan\" fill=\"none\"/></defs></svg>",
			"<script>const y346=\"</script><plaintext></plaintext>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><kbd>raw346</kbd></textarea><title>t446</title><iframe srcdoc=\"<b>b346</b>\"></iframe>",
			"<object data=\"open&#x446",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1952_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1952_1952;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s452\"></slot></template></figure></article>",
			"<div data-d306=\"&#xD83D;&#xDE61;&#xDFE5;&#x110037;&amp;&lt;&gt;&quot;&apos;\" data-e306=\"\u{00f9}\u{263f}\u{1f661}\"></div>",
			"<img/><progress value=\"0.27\" max=\"1\">27%</progress><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"url\"/><track/>",
			"<svg><defs><circle cx=\"9\" cy=\"5\" r=\"3\" stroke=\"maroon\" fill=\"none\"/></defs></svg>",
			"<script>const z352=\"</script><xmp></xmp>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><pre>raw352</pre></textarea><title>t452</title><iframe srcdoc=\"<em>e352</em>\"></iframe>",
			"<audio src=\"open&#x452",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1958_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1958_1958;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s458\"></slot></template></header></section>",
			"<span data-f307=\"&#xD83D;&#xDE62;&#xDFE4;&#x110038;&amp;&lt;&gt;&quot;&apos;\" data-g307=\"\u{00fa}\u{2640}\u{1f662}\"></span>",
			"<area/><progress value=\"0.49\" max=\"1\">49%</progress><link rel=\"preconnect\" href=\"https://u.test\"/><input type=\"email\"/><br/>",
			"<svg><defs><ellipse cx=\"7\" cy=\"4\" rx=\"6\" ry=\"3\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const a358=\"</script><listing></listing>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><mark>raw358</mark></textarea><title>t458</title><iframe srcdoc=\"<u>u358</u>\"></iframe>",
			"<video poster=\"open&#x458",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1964_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1964_1964;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><summary><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s464\"></slot></template></summary></details>",
			"<p data-h308=\"&#xD83D;&#xDE63;&#xDFE3;&#x110039;&amp;&lt;&gt;&quot;&apos;\" data-j308=\"\u{00fb}\u{2641}\u{1f663}\"></p>",
			"<wbr/><meter value=\"0.14\" min=\"0\" max=\"1\">14%</meter><link rel=\"canonical\" href=\"https://u.test/p\"/><input type=\"search\"/><hr/>",
			"<svg><defs><polygon points=\"1,1 9,1 5,8\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const b364=\"</script><noembed></noembed>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><small>raw364</small></textarea><title>t464</title><iframe srcdoc=\"<s>s364</s>\"></iframe>",
			"<embed src=\"open&#x464",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1970_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1970_1970;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog><form><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s470\"></slot></template></form></dialog>",
			"<div data-k309=\"&#xD83D;&#xDE64;&#xDFE2;&#x11003A;&amp;&lt;&gt;&quot;&apos;\" data-m309=\"\u{00fc}\u{2642}\u{1f664}\"></div>",
			"<param/><progress value=\"0.73\" max=\"1\">73%</progress><link rel=\"alternate\" href=\"https://u.test/rss\"/><input type=\"date\"/><br/>",
			"<svg><defs><polyline points=\"0,2 4,8 8,2\" stroke=\"plum\" fill=\"none\"/></defs></svg>",
			"<script>const c370=\"</script><noframes></noframes>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><cite>raw370</cite></textarea><title>t470</title><iframe srcdoc=\"<q>q370</q>\"></iframe>",
			"<object data=\"open&#x470",
			"</form",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1976_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1976_1976;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s476\"></slot></template></article></main>",
			"<span data-n310=\"&#xD83D;&#xDE65;&#xDFE1;&#x11003B;&amp;&lt;&gt;&quot;&apos;\" data-p310=\"\u{00fd}\u{2643}\u{1f665}\"></span>",
			"<source/><progress value=\"0.38\" max=\"1\">38%</progress><link rel=\"icon\" href=\"https://u.test/f.ico\"/><input type=\"time\"/><hr/>",
			"<svg><defs><path d=\"M1 1 L9 5 L1 9 Z\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const d376=\"</script><plaintext></plaintext>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><abbr>raw376</abbr></textarea><title>t476</title><iframe srcdoc=\"<dfn>d376</dfn>\"></iframe>",
			"<iframe src=\"open&#x476",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1982_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1982_1982;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s482\"></slot></template></aside></section>",
			"<p data-q311=\"&#xD83D;&#xDE66;&#xDFE0;&#x11003C;&amp;&lt;&gt;&quot;&apos;\" data-r311=\"\u{00fe}\u{2644}\u{1f666}\"></p>",
			"<area/><meter value=\"0.82\" min=\"0\" max=\"1\">82%</meter><link rel=\"preload\" href=\"https://u.test/i.js\"/><input type=\"week\"/><img/>",
			"<svg><defs><circle cx=\"4\" cy=\"4\" r=\"3\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const e382=\"</script><xmp></xmp>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><kbd>raw382</kbd></textarea><title>t482</title><iframe srcdoc=\"<samp>s382</samp>\"></iframe>",
			"<audio src=\"open&#x482",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1988_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1988_1988;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s488\"></slot></template></header></article>",
			"<div data-s312=\"&#xD83D;&#xDE67;&#xDFDF;&#x11003D;&amp;&lt;&gt;&quot;&apos;\" data-t312=\"\u{00ff}\u{2645}\u{1f667}\"></div>",
			"<br/><progress value=\"0.61\" max=\"1\">61%</progress><link rel=\"preconnect\" href=\"https://u.test\"/><input type=\"month\"/><col/>",
			"<svg><defs><ellipse cx=\"8\" cy=\"4\" rx=\"6\" ry=\"2\" stroke=\"lime\" fill=\"none\"/></defs></svg>",
			"<script>const f388=\"</script><listing></listing>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><pre>raw388</pre></textarea><title>t488</title><iframe srcdoc=\"<var>v388</var>\"></iframe>",
			"<embed src=\"open&#x488",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave1994_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x1994_1994;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s494\"></slot></template></figure></main>",
			"<span data-u313=\"&#xD83D;&#xDE68;&#xDFDE;&#x11003E;&amp;&lt;&gt;&quot;&apos;\" data-v313=\"\u{0100}\u{2646}\u{1f668}\"></span>",
			"<wbr/><meter value=\"0.55\" min=\"0\" max=\"1\">55%</meter><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"color\"/><param/>",
			"<svg><defs><polygon points=\"2,2 10,2 6,9\" stroke=\"aqua\" fill=\"none\"/></defs></svg>",
			"<script>const g394=\"</script><noembed></noembed>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><mark>raw394</mark></textarea><title>t494</title><iframe srcdoc=\"<b>b394</b>\"></iframe>",
			"<video poster=\"open&#x494",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2000_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2000_2000;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s500\"></slot></template></aside></section>",
			"<div data-w314=\"&#xD83D;&#xDE69;&#xDFDF;&#x11003F;&amp;&lt;&gt;&quot;&apos;\" data-x314=\"\u{0101}\u{2647}\u{1f669}\"></div>",
			"<hr/><output name=\"o500\">500</output><link rel=\"preload\" as=\"style\" href=\"https://u.test\"/><input type=\"week\"/><area/>",
			"<svg><defs><polyline points=\"1,1 5,8 9,2\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const h400=\"</script><xmp></xmp>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><code>raw400</code></textarea><title>t500</title><iframe srcdoc=\"<i>i400</i>\"></iframe>",
			"<audio src=\"open&#x500",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2006_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2006_2006;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s506\"></slot></template></nav></article>",
			"<span data-y315=\"&#xD83D;&#xDE6A;&#xDFDF;&#x110040;&amp;&lt;&gt;&quot;&apos;\" data-z315=\"\u{0102}\u{2648}\u{1f66a}\"></span>",
			"<img alt=\"x\"/><kbd>k506</kbd><link rel=\"modulepreload\" href=\"https://u.test\"/><input type=\"time\"/><base href=\"/\"/>",
			"<svg><defs><line x1=\"0\" y1=\"0\" x2=\"12\" y2=\"12\" stroke=\"pink\"/></defs></svg>",
			"<script>const j406=\"</script><noframes></noframes>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><samp>raw406</samp></textarea><title>t506</title><iframe srcdoc=\"<em>e406</em>\"></iframe>",
			"<source src=\"open&#x506",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2012_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2012_2012;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s512\"></slot></template></details></main>",
			"<div data-a316=\"&#xD83D;&#xDE6B;&#xDFDF;&#x110041;&amp;&lt;&gt;&quot;&apos;\" data-b316=\"\u{0103}\u{2649}\u{1f66b}\"></div>",
			"<track kind=\"subtitles\"/><var>v512</var><link rel=\"canonical\" href=\"https://u.test\"/><input type=\"range\"/><meta charset=\"utf-8\"/>",
			"<svg><defs><circle cx=\"6\" cy=\"6\" r=\"4\" stroke=\"cyan\" fill=\"none\"/></defs></svg>",
			"<script>const k412=\"</script><plaintext>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><kbd>raw412</kbd></textarea><title>t512</title><iframe srcdoc=\"<small>s412</small>\"></iframe>",
			"<object data=\"open&#x512",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2018_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2018_2018;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s518\"></slot></template></dialog></section>",
			"<span data-c317=\"&#xD83D;&#xDE6C;&#xDFDF;&#x110042;&amp;&lt;&gt;&quot;&apos;\" data-d317=\"\u{0104}\u{264a}\u{1f66c}\"></span>",
			"<wbr/><time datetime=\"2027-01-01\">t518</time><link rel=\"icon\" href=\"https://u.test/i.png\"/><input type=\"email\"/><param/>",
			"<svg><defs><rect x=\"1\" y=\"1\" width=\"10\" height=\"8\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const m418=\"</script><title></title>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><samp>raw418</samp></textarea><title>t518</title><iframe srcdoc=\"<u>u418</u>\"></iframe>",
			"<picture><img src=\"open&#x518",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2024_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2024_2024;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s524\"></slot></template></header></article>",
			"<div data-e318=\"&#xD83D;&#xDE6D;&#xDFDF;&#x110043;&amp;&lt;&gt;&quot;&apos;\" data-f318=\"\u{0105}\u{264b}\u{1f66d}\"></div>",
			"<br/><progress value=\"0.72\" max=\"1\">72%</progress><link rel=\"stylesheet\" href=\"https://u.test/a.css\"/><input type=\"url\"/><col/>",
			"<svg><defs><path d=\"M0 0 L8 4 L0 8 Z\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const n424=\"</script><style></style>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><pre>raw424</pre></textarea><title>t524</title><iframe srcdoc=\"<mark>m424</mark>\"></iframe>",
			"<canvas width=\"10\" height=\"10\">open&#x524",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2030_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2030_2030;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s530\"></slot></template></figure></main>",
			"<span data-g319=\"&#xD83D;&#xDE6E;&#xDFDF;&#x110044;&amp;&lt;&gt;&quot;&apos;\" data-h319=\"\u{0106}\u{264c}\u{1f66e}\"></span>",
			"<hr/><meter value=\"0.38\" min=\"0\" max=\"1\">38%</meter><link rel=\"alternate\" href=\"https://u.test/feed\"/><input type=\"tel\"/><area/>",
			"<svg><defs><ellipse cx=\"6\" cy=\"5\" rx=\"5\" ry=\"3\" stroke=\"maroon\" fill=\"none\"/></defs></svg>",
			"<script>const p430=\"</script><iframe src=\"x\"></iframe>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><mark>raw430</mark></textarea><title>t530</title><iframe srcdoc=\"<b>b430</b>\"></iframe>",
			"<video poster=\"open&#x530",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2036_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2036_2036;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s536\"></slot></template></aside></section>",
			"<div data-j320=\"&#xD83D;&#xDE6F;&#xDFDF;&#x110045;&amp;&lt;&gt;&quot;&apos;\" data-k320=\"\u{0107}\u{264d}\u{1f66f}\"></div>",
			"<img alt=\"y\"/><output name=\"o536\">536</output><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"number\"/><base href=\"/\"/>",
			"<svg><defs><polygon points=\"0,0 12,0 6,10\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const q436=\"</script><noembed></noembed>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><code>raw436</code></textarea><title>t536</title><iframe srcdoc=\"<i>i436</i>\"></iframe>",
			"<audio src=\"open&#x536",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2042_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2042_2042;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s542\"></slot></template></nav></article>",
			"<span data-m321=\"&#xD83D;&#xDE70;&#xDFDF;&#x110046;&amp;&lt;&gt;&quot;&apos;\" data-n321=\"\u{0108}\u{264e}\u{1f670}\"></span>",
			"<wbr/><kbd>k542</kbd><link rel=\"preload\" as=\"font\" href=\"https://u.test/f.woff2\"/><input type=\"password\"/><col/>",
			"<svg><defs><polyline points=\"0,8 6,0 12,8\" stroke=\"silver\" fill=\"none\"/></defs></svg>",
			"<script>const r442=\"</script><noframes></noframes>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><samp>raw442</samp></textarea><title>t542</title><iframe srcdoc=\"<em>e442</em>\"></iframe>",
			"<source src=\"open&#x542",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2048_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2048_2048;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s548\"></slot></template></details></main>",
			"<div data-p322=\"&#xD83D;&#xDE71;&#xDFDF;&#x110047;&amp;&lt;&gt;&quot;&apos;\" data-q322=\"\u{0109}\u{264f}\u{1f671}\"></div>",
			"<track kind=\"captions\"/><var>v548</var><link rel=\"manifest\" href=\"/m.json\"/><input type=\"search\"/><meta name=\"theme-color\" content=\"#000\"/>",
			"<svg><defs><line x1=\"0\" y1=\"6\" x2=\"12\" y2=\"6\" stroke=\"lime\"/></defs></svg>",
			"<script>const s448=\"</script><listing></listing>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><kbd>raw448</kbd></textarea><title>t548</title><iframe srcdoc=\"<small>s448</small>\"></iframe>",
			"<object data=\"open&#x548",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2054_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2054_2054;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s554\"></slot></template></dialog></section>",
			"<span data-r323=\"&#xD83D;&#xDE72;&#xDFDF;&#x110048;&amp;&lt;&gt;&quot;&apos;\" data-s323=\"\u{010a}\u{2650}\u{1f672}\"></span>",
			"<br/><time datetime=\"2027-01-02\">t554</time><link rel=\"preconnect\" href=\"https://u.test\"/><input type=\"date\"/><param/>",
			"<svg><defs><circle cx=\"5\" cy=\"5\" r=\"3\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const t454=\"</script><xmp></xmp>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><pre>raw454</pre></textarea><title>t554</title><iframe srcdoc=\"<var>v454</var>\"></iframe>",
			"<picture><img src=\"open&#x554",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2060_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2060_2060;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s560\"></slot></template></header></article>",
			"<div data-t324=\"&#xD83D;&#xDE73;&#xDFDF;&#x110049;&amp;&lt;&gt;&quot;&apos;\" data-u324=\"\u{010b}\u{2651}\u{1f673}\"></div>",
			"<hr/><progress value=\"0.84\" max=\"1\">84%</progress><link rel=\"modulepreload\" href=\"https://u.test/m.js\"/><input type=\"time\"/><area/>",
			"<svg><defs><rect x=\"2\" y=\"2\" width=\"8\" height=\"6\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const u460=\"</script><plaintext>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><mark>raw460</mark></textarea><title>t560</title><iframe srcdoc=\"<b>b460</b>\"></iframe>",
			"<canvas width=\"8\" height=\"8\">open&#x560",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2066_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2066_2066;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s566\"></slot></template></figure></main>",
			"<span data-v325=\"&#xD83D;&#xDE74;&#xDFDF;&#x11004A;&amp;&lt;&gt;&quot;&apos;\" data-w325=\"\u{010c}\u{2652}\u{1f674}\"></span>",
			"<wbr/><meter value=\"0.21\" min=\"0\" max=\"1\">21%</meter><link rel=\"icon\" href=\"/fav.ico\"/><input type=\"month\"/><col/>",
			"<svg><defs><ellipse cx=\"7\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"purple\" fill=\"none\"/></defs></svg>",
			"<script>const v466=\"</script><noembed></noembed>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw466</samp></textarea><title>t566</title><iframe srcdoc=\"<em>e466</em>\"></iframe>",
			"<video poster=\"open&#x566",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2072_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2072_2072;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s572\"></slot></template></aside></section>",
			"<div data-x326=\"&#xD83D;&#xDE75;&#xDFDF;&#x11004B;&amp;&lt;&gt;&quot;&apos;\" data-y326=\"\u{010d}\u{2653}\u{1f675}\"></div>",
			"<img alt=\"z\"/><output name=\"o572\">572</output><link rel=\"alternate\" href=\"/rss.xml\"/><input type=\"week\"/><base href=\"/\"/>",
			"<svg><defs><polyline points=\"0,2 4,8 8,2 12,8\" stroke=\"aqua\" fill=\"none\"/></defs></svg>",
			"<script>const w472=\"</script><style></style>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><code>raw472</code></textarea><title>t572</title><iframe srcdoc=\"<i>i472</i>\"></iframe>",
			"<audio src=\"open&#x572",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2078_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2078_2078;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s578\"></slot></template></details></main>",
			"<span data-z327=\"&#xD83D;&#xDE76;&#xDFDF;&#x11004C;&amp;&lt;&gt;&quot;&apos;\" data-a327=\"\u{010e}\u{2654}\u{1f676}\"></span>",
			"<track kind=\"metadata\"/><var>v578</var><link rel=\"preload\" as=\"script\" href=\"/a.js\"/><input type=\"color\"/><meta charset=\"utf-8\"/>",
			"<svg><defs><polygon points=\"2,1 10,1 6,9\" stroke=\"cyan\" fill=\"none\"/></defs></svg>",
			"<script>const x478=\"</script><title></title>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><kbd>raw478</kbd></textarea><title>t578</title><iframe srcdoc=\"<small>s478</small>\"></iframe>",
			"<object data=\"open&#x578",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2084_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2084_2084;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s584\"></slot></template></header></article>",
			"<div data-b328=\"&#xD83D;&#xDE77;&#xDFDF;&#x11004D;&amp;&lt;&gt;&quot;&apos;\" data-c328=\"\u{010f}\u{2655}\u{1f677}\"></div>",
			"<br/><progress value=\"0.91\" max=\"1\">91%</progress><link rel=\"stylesheet\" href=\"/s.css\"/><input type=\"range\"/><col/>",
			"<svg><defs><path d=\"M0 0 L10 5 L0 10 Z\" stroke=\"orange\" fill=\"none\"/></defs></svg>",
			"<script>const y484=\"</script><noframes></noframes>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><pre>raw484</pre></textarea><title>t584</title><iframe srcdoc=\"<mark>m484</mark>\"></iframe>",
			"<embed src=\"open&#x584",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2090_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2090_2090;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s590\"></slot></template></figure></main>",
			"<span data-d329=\"&#xD83D;&#xDE78;&#xDFDF;&#x11004E;&amp;&lt;&gt;&quot;&apos;\" data-e329=\"\u{0110}\u{2656}\u{1f678}\"></span>",
			"<hr/><meter value=\"0.64\" min=\"0\" max=\"1\">64%</meter><link rel=\"canonical\" href=\"https://u.test\"/><input type=\"email\"/><area/>",
			"<svg><defs><circle cx=\"7\" cy=\"7\" r=\"5\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const z490=\"</script><iframe src=\"y\"></iframe>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><mark>raw490</mark></textarea><title>t590</title><iframe srcdoc=\"<b>b490</b>\"></iframe>",
			"<video poster=\"open&#x590",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2096_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2096_2096;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s596\"></slot></template></aside></section>",
			"<div data-f330=\"&#xD83D;&#xDE79;&#xDFDF;&#x11004F;&amp;&lt;&gt;&quot;&apos;\" data-g330=\"\u{0111}\u{2657}\u{1f679}\"></div>",
			"<img alt=\"w\"/><output name=\"o596\">596</output><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"url\"/><base href=\"/\"/>",
			"<svg><defs><line x1=\"1\" y1=\"1\" x2=\"11\" y2=\"11\" stroke=\"maroon\"/></defs></svg>",
			"<script>const a496=\"</script><noembed></noembed>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><code>raw496</code></textarea><title>t596</title><iframe srcdoc=\"<i>i496</i>\"></iframe>",
			"<audio src=\"open&#x596",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2102_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2102_2102;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s602\"></slot></template></nav></article>",
			"<span data-h331=\"&#xD83D;&#xDE7A;&#xDFDF;&#x110050;&amp;&lt;&gt;&quot;&apos;\" data-j331=\"\u{0112}\u{2658}\u{1f67a}\"></span>",
			"<wbr/><kbd>k602</kbd><link rel=\"preload\" as=\"image\" href=\"/i.png\"/><input type=\"number\"/><col/>",
			"<svg><defs><polyline points=\"1,7 5,1 9,7 13,1\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const b502=\"</script><xmp></xmp>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw502</samp></textarea><title>t602</title><iframe srcdoc=\"<em>e502</em>\"></iframe>",
			"<source src=\"open&#x602",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2108_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2108_2108;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s608\"></slot></template></details></main>",
			"<div data-k332=\"&#xD83D;&#xDE7B;&#xDFDF;&#x110051;&amp;&lt;&gt;&quot;&apos;\" data-m332=\"\u{0113}\u{2659}\u{1f67b}\"></div>",
			"<track kind=\"descriptions\"/><var>v608</var><link rel=\"stylesheet\" href=\"/t.css\"/><input type=\"tel\"/><meta name=\"viewport\" content=\"width=device-width\"/>",
			"<svg><defs><ellipse cx=\"6\" cy=\"6\" rx=\"5\" ry=\"2\" stroke=\"silver\" fill=\"none\"/></defs></svg>",
			"<script>const c508=\"</script><listing></listing>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><kbd>raw508</kbd></textarea><title>t608</title><iframe srcdoc=\"<small>s508</small>\"></iframe>",
			"<object data=\"open&#x608",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2114_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2114_2114;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s614\"></slot></template></dialog></section>",
			"<span data-n333=\"&#xD83D;&#xDE7C;&#xDFDF;&#x110052;&amp;&lt;&gt;&quot;&apos;\" data-p333=\"\u{0114}\u{265a}\u{1f67c}\"></span>",
			"<br/><time datetime=\"2027-01-03\">t614</time><link rel=\"icon\" href=\"/i.svg\"/><input type=\"week\"/><param/>",
			"<svg><defs><rect x=\"0\" y=\"0\" width=\"12\" height=\"6\" stroke=\"olive\" fill=\"none\"/></defs></svg>",
			"<script>const d514=\"</script><noframes></noframes>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><pre>raw514</pre></textarea><title>t614</title><iframe srcdoc=\"<var>v514</var>\"></iframe>",
			"<picture><img src=\"open&#x614",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2120_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2120_2120;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s620\"></slot></template></header></article>",
			"<div data-q334=\"&#xD83D;&#xDE7D;&#xDFDF;&#x110053;&amp;&lt;&gt;&quot;&apos;\" data-r334=\"\u{0115}\u{265b}\u{1f67d}\"></div>",
			"<hr/><progress value=\"0.47\" max=\"1\">47%</progress><link rel=\"canonical\" href=\"https://u.test\"/><input type=\"password\"/><col/>",
			"<svg><defs><polygon points=\"1,1 11,1 6,10\" stroke=\"pink\" fill=\"none\"/></defs></svg>",
			"<script>const e520=\"</script><plaintext>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><mark>raw520</mark></textarea><title>t620</title><iframe srcdoc=\"<b>b520</b>\"></iframe>",
			"<embed src=\"open&#x620",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2126_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2126_2126;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s626\"></slot></template></figure></main>",
			"<span data-s335=\"&#xD83D;&#xDE7E;&#xDFDF;&#x110054;&amp;&lt;&gt;&quot;&apos;\" data-t335=\"\u{0116}\u{265c}\u{1f67e}\"></span>",
			"<wbr/><meter value=\"0.33\" min=\"0\" max=\"1\">33%</meter><link rel=\"dns-prefetch\" href=\"https://u.test\"/><input type=\"month\"/><area/>",
			"<svg><defs><circle cx=\"8\" cy=\"4\" rx=\"4\" r=\"3\" stroke=\"purple\" fill=\"none\"/></defs></svg>",
			"<script>const f526=\"</script><noembed></noembed>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw526</samp></textarea><title>t626</title><iframe srcdoc=\"<em>e526</em>\"></iframe>",
			"<video poster=\"open&#x626",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2132_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2132_2132;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s632\"></slot></template></aside></section>",
			"<div data-u336=\"&#xD83D;&#xDE7F;&#xDFDF;&#x110055;&amp;&lt;&gt;&quot;&apos;\" data-v336=\"\u{0117}\u{265d}\u{1f67f}\"></div>",
			"<img alt=\"q\"/><output name=\"o632\">632</output><link rel=\"preload\" as=\"style\" href=\"/c.css\"/><input type=\"time\"/><base href=\"/\"/>",
			"<svg><defs><path d=\"M1 1 L9 1 L5 9 Z\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const g532=\"</script><style></style>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><code>raw532</code></textarea><title>t632</title><iframe srcdoc=\"<i>i532</i>\"></iframe>",
			"<audio src=\"open&#x632",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2138_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2138_2138;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s638\"></slot></template></figure></main>",
			"<span data-w337=\"&#xD83D;&#xDE80;&#xDFDF;&#x110056;&amp;&lt;&gt;&quot;&apos;\" data-x337=\"\u{0118}\u{265e}\u{1f680}\"></span>",
			"<wbr/><meter value=\"0.78\" min=\"0\" max=\"1\">78%</meter><link rel=\"manifest\" href=\"/app.json\"/><input type=\"color\"/><col/>",
			"<svg><defs><line x1=\"0\" y1=\"12\" x2=\"12\" y2=\"0\" stroke=\"lime\"/></defs></svg>",
			"<script>const h538=\"</script><noembed></noembed>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw538</samp></textarea><title>t638</title><iframe srcdoc=\"<em>e538</em>\"></iframe>",
			"<video poster=\"open&#x638",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2144_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2144_2144;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s644\"></slot></template></nav></article>",
			"<span data-y338=\"&#xD83D;&#xDE81;&#xDFDF;&#x110057;&amp;&lt;&gt;&quot;&apos;\" data-z338=\"\u{0119}\u{265f}\u{1f681}\"></span>",
			"<wbr/><kbd>k644</kbd><link rel=\"preload\" as=\"fetch\" href=\"/data.json\"/><input type=\"url\"/><col/>",
			"<svg><defs><rect x=\"1\" y=\"1\" width=\"10\" height=\"6\" stroke=\"navy\" fill=\"none\"/></defs></svg>",
			"<script>const j544=\"</script><xmp></xmp>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw544</samp></textarea><title>t644</title><iframe srcdoc=\"<em>e544</em>\"></iframe>",
			"<source src=\"open&#x644",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2150_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2150_2150;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s650\"></slot></template></details></main>",
			"<div data-a339=\"&#xD83D;&#xDE82;&#xDFDF;&#x110058;&amp;&lt;&gt;&quot;&apos;\" data-b339=\"\u{011a}\u{2660}\u{1f682}\"></div>",
			"<track kind=\"chapters\"/><var>v650</var><link rel=\"alternate\" href=\"/atom.xml\"/><input type=\"date\"/><meta name=\"description\" content=\"d\"/>",
			"<svg><defs><circle cx=\"6\" cy=\"6\" r=\"4\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const k550=\"</script><listing></listing>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><kbd>raw550</kbd></textarea><title>t650</title><iframe srcdoc=\"<small>s550</small>\"></iframe>",
			"<object data=\"open&#x650",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2156_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2156_2156;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s656\"></slot></template></dialog></section>",
			"<span data-c340=\"&#xD83D;&#xDE83;&#xDFDF;&#x110059;&amp;&lt;&gt;&quot;&apos;\" data-d340=\"\u{011b}\u{2661}\u{1f683}\"></span>",
			"<br/><time datetime=\"2027-01-04\">t656</time><link rel=\"preconnect\" href=\"https://u.test\"/><input type=\"search\"/><param/>",
			"<svg><defs><polygon points=\"0,0 10,0 5,9\" stroke=\"aqua\" fill=\"none\"/></defs></svg>",
			"<script>const m556=\"</script><title></title>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><pre>raw556</pre></textarea><title>t656</title><iframe srcdoc=\"<var>v556</var>\"></iframe>",
			"<picture><img src=\"open&#x656",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2162_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2162_2162;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootserializable shadowrootslotassignment=\"manual\"><slot name=\"s662\"></slot></template></header></article>",
			"<div data-e341=\"&#xD83D;&#xDE84;&#xDFDF;&#x11005A;&amp;&lt;&gt;&quot;&apos;\" data-f341=\"\u{011c}\u{2662}\u{1f684}\"></div>",
			"<hr/><progress value=\"0.16\" max=\"1\">16%</progress><link rel=\"modulepreload\" href=\"/mod.js\"/><input type=\"range\"/><col/>",
			"<svg><defs><ellipse cx=\"5\" cy=\"5\" rx=\"4\" ry=\"2\" stroke=\"teal\" fill=\"none\"/></defs></svg>",
			"<script>const n562=\"</script><plaintext>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><mark>raw562</mark></textarea><title>t662</title><iframe srcdoc=\"<b>b562</b>\"></iframe>",
			"<canvas width=\"6\" height=\"6\">open&#x662",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2168_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2168_2168;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s668\"></slot></template></figure></main>",
			"<span data-g342=\"&#xD83D;&#xDE85;&#xDFDF;&#x11005B;&amp;&lt;&gt;&quot;&apos;\" data-h342=\"\u{011d}\u{2663}\u{1f685}\"></span>",
			"<wbr/><meter value=\"0.59\" min=\"0\" max=\"1\">59%</meter><link rel=\"preload\" as=\"style\" href=\"/s.css\"/><input type=\"time\"/><area/>",
			"<svg><defs><polyline points=\"0,6 4,0 8,6 12,0\" stroke=\"cyan\" fill=\"none\"/></defs></svg>",
			"<script>const p568=\"</script><noembed></noembed>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><samp>raw568</samp></textarea><title>t668</title><iframe srcdoc=\"<em>e568</em>\"></iframe>",
			"<video poster=\"open&#x668",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2174_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2174_2174;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s674\"></slot></template></aside></section>",
			"<div data-j343=\"&#xD83D;&#xDE86;&#xDFDF;&#x11005C;&amp;&lt;&gt;&quot;&apos;\" data-k343=\"\u{011e}\u{2664}\u{1f686}\"></div>",
			"<img alt=\"p\"/><output name=\"o674\">674</output><link rel=\"canonical\" href=\"https://u.test\"/><input type=\"week\"/><base href=\"/\"/>",
			"<svg><defs><rect x=\"2\" y=\"2\" width=\"8\" height=\"8\" stroke=\"gold\" fill=\"none\"/></defs></svg>",
			"<script>const q574=\"</script><style></style>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><code>raw574</code></textarea><title>t674</title><iframe srcdoc=\"<i>i574</i>\"></iframe>",
			"<audio src=\"open&#x674",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2180_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2180_2180;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s680\"></slot></template></details></main>",
			"<div data-m344=\"&#xD83D;&#xDE87;&#xDFDF;&#x11005D;&amp;&lt;&gt;&quot;&apos;\" data-n344=\"\u{011f}\u{2665}\u{1f687}\"></div>",
			"<track kind=\"subtitles\"/><var>v680</var><link rel=\"icon\" href=\"/icon.svg\"/><input type=\"month\"/><meta charset=\"utf-8\"/>",
			"<svg><defs><ellipse cx=\"8\" cy=\"4\" rx=\"6\" ry=\"2\" stroke=\"orange\" fill=\"none\"/></defs></svg>",
			"<script>const r580=\"</script><noframes></noframes>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><kbd>raw580</kbd></textarea><title>t680</title><iframe srcdoc=\"<small>s580</small>\"></iframe>",
			"<object data=\"open&#x680",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2186_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2186_2186;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s686\"></slot></template></dialog></article>",
			"<div data-m345=\"&#xD83D;&#xDE88;&#xDFE0;&#x11005E;&amp;&lt;&gt;&quot;&apos;\" data-n345=\"\u{0121}\u{2605}\u{1f688}\"></div>",
			"<source media=\"all\"/><samp>v686</samp><link rel=\"preload\" href=\"/a.js\"/><input type=\"week\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"0,0 10,5 5,10\" stroke=\"purple\" fill=\"none\"/></g></svg>",
			"<script>const r586=\"</script><noembed></noembed>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><code>raw586</code></textarea><title>t686</title><iframe srcdoc=\"<mark>s586</mark>\"></iframe>",
			"<embed src=\"open&#x686",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2192_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2192_2192;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s692\"></slot></template></details></section>",
			"<div data-m346=\"&#xD83D;&#xDE89;&#xDFE1;&#x11005F;&amp;&lt;&gt;&quot;&apos;\" data-n346=\"\u{0123}\u{266a}\u{1f689}\"></div>",
			"<area shape=\"rect\"/><cite>v692</cite><link rel=\"modulepreload\" href=\"/m.js\"/><input type=\"time\"/><meta http-equiv=\"refresh\"/>",
			"<svg><g><polyline points=\"0,0 6,3 12,0\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r592=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><var>raw592</var></textarea><title>t692</title><iframe srcdoc=\"<abbr>s592</abbr>\"></iframe>",
			"<iframe src=\"open&#x692",
			"</template",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2198_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2198_2198;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s698\"></slot></template></dialog></main>",
			"<div data-m347=\"&#xD83D;&#xDE8A;&#xDFE2;&#x110060;&amp;&lt;&gt;&quot;&apos;\" data-n347=\"\u{0125}\u{266b}\u{1f68a}\"></div>",
			"<wbr/><data value=\"2198\">v698</data><link rel=\"dns-prefetch\" href=\"//a.example\"/><input type=\"color\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"8\" height=\"4\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r598=\"</script><xmp></xmp>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><kbd>raw598</kbd></textarea><title>t698</title><iframe srcdoc=\"<sub>s598</sub>\"></iframe>",
			"<video src=\"open&#x698",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2204_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2204_2204;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s704\"></slot></template></details></article>",
			"<div data-m348=\"&#xD83D;&#xDE8B;&#xDFE3;&#x110061;&amp;&lt;&gt;&quot;&apos;\" data-n348=\"\u{0127}\u{266c}\u{1f68b}\"></div>",
			"<param name=\"p\"/><time datetime=\"2027-01-01\">v704</time><link rel=\"preconnect\" href=\"//b.example\"/><input type=\"range\"/><meta name=\"description\"/>",
			"<svg><g><circle cx=\"5\" cy=\"5\" r=\"4\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r604=\"</script><noframes></noframes>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw604</samp></textarea><title>t704</title><iframe srcdoc=\"<sup>s604</sup>\"></iframe>",
			"<audio src=\"open&#x704",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2210_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2210_2210;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s710\"></slot></template></dialog></section>",
			"<div data-m349=\"&#xD83D;&#xDE8C;&#xDFE4;&#x110062;&amp;&lt;&gt;&quot;&apos;\" data-n349=\"\u{0129}\u{266d}\u{1f68c}\"></div>",
			"<track kind=\"captions\"/><cite>v710</cite><link rel=\"canonical\" href=\"/c\"/><input type=\"tel\"/><meta name=\"robots\"/>",
			"<svg><g><line x1=\"0\" y1=\"0\" x2=\"10\" y2=\"10\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r610=\"</script><noembed></noembed>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><code>raw610</code></textarea><title>t710</title><iframe srcdoc=\"<dfn>s610</dfn>\"></iframe>",
			"<canvas width=\"open&#x710",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2216_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2216_2216;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s716\"></slot></template></details></main>",
			"<div data-m350=\"&#xD83D;&#xDE8D;&#xDFE5;&#x110063;&amp;&lt;&gt;&quot;&apos;\" data-n350=\"\u{012b}\u{266e}\u{1f68d}\"></div>",
			"<source type=\"video/webm\"/><var>v716</var><link rel=\"alternate\" href=\"/rss.xml\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M0 0 L10 10 Z\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r616=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><kbd>raw616</kbd></textarea><title>t716</title><iframe srcdoc=\"<del>s616</del>\"></iframe>",
			"<object data=\"open&#x716",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2222_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2222_2222;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><details open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s722\"></slot></template></details></article>",
			"<div data-m351=\"&#xD83D;&#xDE8E;&#xDFE6;&#x110064;&amp;&lt;&gt;&quot;&apos;\" data-n351=\"\u{012d}\u{266f}\u{1f68e}\"></div>",
			"<track kind=\"chapters\"/><dfn>v722</dfn><link rel=\"stylesheet\" href=\"/s.css\"/><input type=\"email\"/><meta name=\"keywords\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r622=\"</script><xmp></xmp>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><small>raw622</small></textarea><title>t722</title><iframe srcdoc=\"<ins>s622</ins>\"></iframe>",
			"<embed src=\"open&#x722",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2228_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2228_2228;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s728\"></slot></template></details></section>",
			"<div data-m352=\"&#xD83D;&#xDE8F;&#xDFE7;&#x110065;&amp;&lt;&gt;&quot;&apos;\" data-n352=\"\u{012f}\u{2670}\u{1f68f}\"></div>",
			"<wbr/><samp>v728</samp><link rel=\"icon\" href=\"/f.ico\"/><input type=\"search\"/><meta charset=\"utf-8\"/>",
			"<svg><g><polygon points=\"0,0 8,4 4,8\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r628=\"</script><noframes></noframes>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><var>raw628</var></textarea><title>t728</title><iframe srcdoc=\"<em>s628</em>\"></iframe>",
			"<iframe src=\"open&#x728",
			"</template",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2234_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2234_2234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s734\"></slot></template></dialog></main>",
			"<div data-m353=\"&#xD83D;&#xDE90;&#xDFE8;&#x110066;&amp;&lt;&gt;&quot;&apos;\" data-n353=\"\u{0131}\u{2671}\u{1f690}\"></div>",
			"<area shape=\"circle\"/><data value=\"2234\">v734</data><link rel=\"preload\" href=\"/b.js\"/><input type=\"date\"/><meta name=\"viewport\"/>",
			"<svg><g><polyline points=\"0,0 5,5 10,0\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r634=\"</script><noembed></noembed>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><code>raw634</code></textarea><title>t734</title><iframe srcdoc=\"<b>s634</b>\"></iframe>",
			"<video src=\"open&#x734",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2240_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2240_2240;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s740\"></slot></template></dialog></article>",
			"<div data-m354=\"&#xD83D;&#xDE91;&#xDFE9;&#x110067;&amp;&lt;&gt;&quot;&apos;\" data-n354=\"\u{0133}\u{2672}\u{1f691}\"></div>",
			"<source media=\"(min-width:600px)\"/><time datetime=\"2027-01-01\">v740</time><link rel=\"modulepreload\" href=\"/n.js\"/><input type=\"month\"/><meta name=\"referrer\"/>",
			"<svg><g><rect x=\"2\" y=\"3\" width=\"6\" height=\"5\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r640=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw640</samp></textarea><title>t740</title><iframe srcdoc=\"<i>s640</i>\"></iframe>",
			"<audio src=\"open&#x740",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2246_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2246_2246;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s746\"></slot></template></dialog></section>",
			"<div data-m355=\"&#xD83D;&#xDE92;&#xDFEA;&#x110068;&amp;&lt;&gt;&quot;&apos;\" data-n355=\"\u{0135}\u{2673}\u{1f692}\"></div>",
			"<track kind=\"metadata\"/><cite>v746</cite><link rel=\"dns-prefetch\" href=\"//c.example\"/><input type=\"week\"/><meta name=\"generator\"/>",
			"<svg><g><circle cx=\"4\" cy=\"4\" r=\"3\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r646=\"</script><noframes></noframes>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><code>raw646</code></textarea><title>t746</title><iframe srcdoc=\"<mark>s646</mark>\"></iframe>",
			"<canvas width=\"open&#x746",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2252_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2252_2252;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s752\"></slot></template></dialog></main>",
			"<div data-m356=\"&#xD83D;&#xDE93;&#xDFEB;&#x110069;&amp;&lt;&gt;&quot;&apos;\" data-n356=\"\u{0137}\u{2674}\u{1f693}\"></div>",
			"<param name=\"mode\"/><var>v752</var><link rel=\"preconnect\" href=\"//d.example\"/><input type=\"time\"/><meta http-equiv=\"content-type\"/>",
			"<svg><g><line x1=\"1\" y1=\"1\" x2=\"9\" y2=\"9\" stroke=\"violet\" fill=\"none\"/></g></svg>",
			"<script>const r652=\"</script><xmp></xmp>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><kbd>raw652</kbd></textarea><title>t752</title><iframe srcdoc=\"<small>s652</small>\"></iframe>",
			"<object data=\"open&#x752",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2258_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2258_2258;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s758\"></slot></template></details></article>",
			"<div data-m357=\"&#xD83D;&#xDE94;&#xDFEC;&#x11006A;&amp;&lt;&gt;&quot;&apos;\" data-n357=\"\u{0139}\u{2675}\u{1f694}\"></div>",
			"<wbr/><cite>v758</cite><link rel=\"icon\" href=\"/icon.png\"/><input type=\"url\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"7\" cy=\"3\" rx=\"5\" ry=\"2\" stroke=\"wheat\" fill=\"none\"/></g></svg>",
			"<script>const r658=\"</script><noembed></noembed>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><var>raw658</var></textarea><title>t758</title><iframe srcdoc=\"<abbr>s658</abbr>\"></iframe>",
			"<embed src=\"open&#x758",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2264_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2264_2264;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s764\"></slot></template></dialog></section>",
			"<div data-m358=\"&#xD83D;&#xDE95;&#xDFED;&#x11006B;&amp;&lt;&gt;&quot;&apos;\" data-n358=\"\u{013b}\u{2676}\u{1f695}\"></div>",
			"<track kind=\"subtitles\"/><dfn>v764</dfn><link rel=\"preload\" href=\"/c.js\"/><input type=\"range\"/><meta name=\"description\"/>",
			"<svg><g><rect x=\"0\" y=\"0\" width=\"10\" height=\"6\" stroke=\"azure\" fill=\"none\"/></g></svg>",
			"<script>const r664=\"</script><noframes></noframes>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw664</samp></textarea><title>t764</title><iframe srcdoc=\"<cite>s664</cite>\"></iframe>",
			"<iframe src=\"open&#x764",
			"</template",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2270_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2270_2270;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s770\"></slot></template></dialog></main>",
			"<div data-m359=\"&#xD83D;&#xDE96;&#xDFEE;&#x11006C;&amp;&lt;&gt;&quot;&apos;\" data-n359=\"\u{013d}\u{2677}\u{1f696}\"></div>",
			"<source type=\"audio/ogg\"/><data value=\"2270\">v770</data><link rel=\"alternate\" href=\"/atom.xml\"/><input type=\"email\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"0,0 4,6 8,2\" stroke=\"beige\" fill=\"none\"/></g></svg>",
			"<script>const r670=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><code>raw670</code></textarea><title>t770</title><iframe srcdoc=\"<dfn>s670</dfn>\"></iframe>",
			"<video src=\"open&#x770",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2276_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2276_2276;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s776\"></slot></template></details></section>",
			"<div data-m360=\"&#xD83D;&#xDE97;&#xDFEF;&#x11006D;&amp;&lt;&gt;&quot;&apos;\" data-n360=\"\u{013f}\u{2678}\u{1f697}\"></div>",
			"<area shape=\"poly\"/><var>v776</var><link rel=\"modulepreload\" href=\"/k.js\"/><input type=\"color\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"0,0 10,2 5,9\" stroke=\"bisque\" fill=\"none\"/></g></svg>",
			"<script>const r676=\"</script><noembed></noembed>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw676</samp></textarea><title>t776</title><iframe srcdoc=\"<em>s676</em>\"></iframe>",
			"<canvas width=\"open&#x776",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2282_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2282_2282;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s782\"></slot></template></dialog></article>",
			"<div data-m361=\"&#xD83D;&#xDE98;&#xDFF0;&#x11006E;&amp;&lt;&gt;&quot;&apos;\" data-n361=\"\u{0141}\u{2679}\u{1f698}\"></div>",
			"<track kind=\"descriptions\"/><time datetime=\"2027-01-01\">v782</time><link rel=\"stylesheet\" href=\"/t.css\"/><input type=\"tel\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M0 0 L8 4 L4 8 Z\" stroke=\"ivory\" fill=\"none\"/></g></svg>",
			"<script>const r682=\"</script><noframes></noframes>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw682</kbd></textarea><title>t782</title><iframe srcdoc=\"<ins>s682</ins>\"></iframe>",
			"<audio src=\"open&#x782",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2288_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2288_2288;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s788\"></slot></template></dialog></section>",
			"<div data-m362=\"&#xD83D;&#xDE99;&#xDFF1;&#x11006F;&amp;&lt;&gt;&quot;&apos;\" data-n362=\"\u{0143}\u{267a}\u{1f699}\"></div>",
			"<wbr/><dfn>v788</dfn><link rel=\"canonical\" href=\"/d\"/><input type=\"search\"/><meta name=\"keywords\"/>",
			"<svg><g><circle cx=\"6\" cy=\"6\" r=\"5\" stroke=\"khaki\" fill=\"none\"/></g></svg>",
			"<script>const r688=\"</script><xmp></xmp>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><var>raw688</var></textarea><title>t788</title><iframe srcdoc=\"<sup>s688</sup>\"></iframe>",
			"<embed src=\"open&#x788",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2294_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2294_2294;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s794\"></slot></template></dialog></main>",
			"<div data-m363=\"&#xD83D;&#xDE9A;&#xDFF2;&#x110070;&amp;&lt;&gt;&quot;&apos;\" data-n363=\"\u{0145}\u{267b}\u{1f69a}\"></div>",
			"<source media=\"print\"/><samp>v794</samp><link rel=\"preload\" href=\"/e.js\"/><input type=\"week\"/><meta name=\"description\"/>",
			"<svg><g><line x1=\"0\" y1=\"5\" x2=\"10\" y2=\"5\" stroke=\"linen\" fill=\"none\"/></g></svg>",
			"<script>const r694=\"</script><noframes></noframes>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><code>raw694</code></textarea><title>t794</title><iframe srcdoc=\"<mark>s694</mark>\"></iframe>",
			"<object data=\"open&#x794",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2300_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2300_2300;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s800\"></slot></template></dialog></section>",
			"<div data-m364=\"&#xD83D;&#xDE9B;&#xDFF3;&#x110071;&amp;&lt;&gt;&quot;&apos;\" data-n364=\"\u{0147}\u{267c}\u{1f69b}\"></div>",
			"<track kind=\"chapters\"/><cite>v800</cite><link rel=\"dns-prefetch\" href=\"//e.example\"/><input type=\"date\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"8\" cy=\"3\" rx=\"5\" ry=\"2\" stroke=\"salmon\" fill=\"none\"/></g></svg>",
			"<script>const r700=\"</script><noembed></noembed>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><var>raw700</var></textarea><title>t800</title><iframe srcdoc=\"<del>s700</del>\"></iframe>",
			"<iframe src=\"open&#x800",
			"</template",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2306_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2306_2306;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s806\"></slot></template></dialog></main>",
			"<div data-m365=\"&#xD83D;&#xDE9C;&#xDFF4;&#x110072;&amp;&lt;&gt;&quot;&apos;\" data-n365=\"\u{0149}\u{267d}\u{1f69c}\"></div>",
			"<track kind=\"metadata\"/><dfn>v806</dfn><link rel=\"preload\" href=\"/f.js\"/><input type=\"range\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"3\" y=\"1\" width=\"7\" height=\"5\" stroke=\"tomato\" fill=\"none\"/></g></svg>",
			"<script>const r706=\"</script><noframes></noframes>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><samp>raw706</samp></textarea><title>t806</title><iframe srcdoc=\"<b>s706</b>\"></iframe>",
			"<canvas width=\"open&#x806",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2312_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2312_2312;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s812\"></slot></template></dialog></article>",
			"<div data-m366=\"&#xD83D;&#xDE9D;&#xDFF5;&#x110073;&amp;&lt;&gt;&quot;&apos;\" data-n366=\"\u{014b}\u{267e}\u{1f69d}\"></div>",
			"<wbr/><time datetime=\"2027-01-01\">v812</time><link rel=\"icon\" href=\"/icon.avif\"/><input type=\"month\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"0,0 7,2 10,8\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r712=\"</script><noembed></noembed>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw712</kbd></textarea><title>t812</title><iframe srcdoc=\"<small>s712</small>\"></iframe>",
			"<video src=\"open&#x812",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2318_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2318_2318;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s818\"></slot></template></dialog></section>",
			"<div data-m367=\"&#xD83D;&#xDE9E;&#xDFF6;&#x110074;&amp;&lt;&gt;&quot;&apos;\" data-n367=\"\u{014d}\u{267f}\u{1f69e}\"></div>",
			"<track kind=\"captions\"/><data value=\"2318\">v818</data><link rel=\"preload\" href=\"/g.js\"/><input type=\"email\"/><meta name=\"generator\"/>",
			"<svg><g><circle cx=\"5\" cy=\"5\" r=\"3\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r718=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><samp>raw718</samp></textarea><title>t818</title><iframe srcdoc=\"<dfn>s718</dfn>\"></iframe>",
			"<embed src=\"open&#x818",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2324_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2324_2324;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s824\"></slot></template></dialog></article>",
			"<div data-m368=\"&#xD83D;&#xDE9F;&#xDFF7;&#x110075;&amp;&lt;&gt;&quot;&apos;\" data-n368=\"\u{0151}\u{2681}\u{1f69f}\"></div>",
			"<area shape=\"rect\"/><data value=\"2324\">v824</data><link rel=\"modulepreload\" href=\"/h.js\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r724=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw724</kbd></textarea><title>t824</title><iframe srcdoc=\"<cite>s724</cite>\"></iframe>",
			"<embed src=\"open&#x824",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2330_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2330_2330;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s830\"></slot></template></dialog></aside>",
			"<div data-m369=\"&#xD83D;&#xDEA0;&#xDFF8;&#x110076;&amp;&lt;&gt;&quot;&apos;\" data-n369=\"\u{0153}\u{2682}\u{1f6a0}\"></div>",
			"<wbr/><data value=\"2330\">v830</data><link rel=\"dns-prefetch\" href=\"/i.js\"/><input type=\"search\"/><meta name=\"keywords\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"8\" height=\"6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r730=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><var>raw730</var></textarea><title>t830</title><iframe srcdoc=\"<abbr>s730</abbr>\"></iframe>",
			"<embed src=\"open&#x830",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2336_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2336_2336;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s836\"></slot></template></dialog></header>",
			"<div data-m370=\"&#xD83D;&#xDEA1;&#xDFF9;&#x110077;&amp;&lt;&gt;&quot;&apos;\" data-n370=\"\u{0155}\u{2683}\u{1f6a1}\"></div>",
			"<hr/><data value=\"2336\">v836</data><link rel=\"preconnect\" href=\"/j.js\"/><input type=\"tel\"/><meta name=\"description\"/>",
			"<svg><g><line x1=\"0\" y1=\"0\" x2=\"9\" y2=\"9\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r736=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><mark>raw736</mark></textarea><title>t836</title><iframe srcdoc=\"<time>s736</time>\"></iframe>",
			"<embed src=\"open&#x836",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2342_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2342_2342;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s842\"></slot></template></dialog></footer>",
			"<div data-m371=\"&#xD83D;&#xDEA2;&#xDFFA;&#x110078;&amp;&lt;&gt;&quot;&apos;\" data-n371=\"\u{0157}\u{2684}\u{1f6a2}\"></div>",
			"<br/><data value=\"2342\">v842</data><link rel=\"stylesheet\" href=\"/k.css\"/><input type=\"text\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"0,0 4,8 8,0\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r742=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw742</sub></textarea><title>t842</title><iframe srcdoc=\"<sup>s742</sup>\"></iframe>",
			"<embed src=\"open&#x842",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2348_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2348_2348;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s848\"></slot></template></dialog></main>",
			"<div data-m372=\"&#xD83D;&#xDEA3;&#xDFFB;&#x110079;&amp;&lt;&gt;&quot;&apos;\" data-n372=\"\u{0159}\u{2685}\u{1f6a3}\"></div>",
			"<col/><data value=\"2348\">v848</data><link rel=\"icon\" href=\"/l.ico\"/><input type=\"time\"/><meta name=\"theme-color\"/>",
			"<svg><g><polygon points=\"0,0 5,10 10,0\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r748=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><q>raw748</q></textarea><title>t848</title><iframe srcdoc=\"<s>s748</s>\"></iframe>",
			"<embed src=\"open&#x848",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2354_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2354_2354;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s854\"></slot></template></dialog></nav>",
			"<div data-m373=\"&#xD83D;&#xDEA4;&#xDFFC;&#x11007a;&amp;&lt;&gt;&quot;&apos;\" data-n373=\"\u{015b}\u{2686}\u{1f6a4}\"></div>",
			"<source src=\"/m.mp4\"/><data value=\"2354\">v854</data><link rel=\"alternate\" href=\"/m.xml\"/><input type=\"week\"/><meta name=\"viewport\"/>",
			"<svg><g><path d=\"M0 0 L8 8 Z\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r754=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><u>raw754</u></textarea><title>t854</title><iframe srcdoc=\"<b>s754</b>\"></iframe>",
			"<embed src=\"open&#x854",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2360_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2360_2360;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s860\"></slot></template></dialog></figure>",
			"<div data-m374=\"&#xD83D;&#xDEA5;&#xDFFD;&#x11007b;&amp;&lt;&gt;&quot;&apos;\" data-n374=\"\u{015d}\u{2687}\u{1f6a5}\"></div>",
			"<embed src=\"/n.swf\"/><data value=\"2360\">v860</data><link rel=\"manifest\" href=\"/n.json\"/><input type=\"color\"/><meta name=\"referrer\"/>",
			"<svg><g><text x=\"1\" y=\"9\" fill=\"currentcolor\">s860</text></g></svg>",
			"<script>const r760=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><i>raw760</i></textarea><title>t860</title><iframe srcdoc=\"<p>s760</p>\"></iframe>",
			"<embed src=\"open&#x860",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2366_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2366_2366;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary>s866</summary><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s866\"></slot></template></details>",
			"<div data-m375=\"&#xD83D;&#xDEA6;&#xDFFE;&#x11007c;&amp;&lt;&gt;&quot;&apos;\" data-n375=\"\u{015f}\u{2688}\u{1f6a6}\"></div>",
			"<param name=\"p\" value=\"v\"/><data value=\"2366\">v866</data><link rel=\"canonical\" href=\"/o\"/><input type=\"date\"/><meta name=\"application-name\"/>",
			"<svg><g><use href=\"#s866\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r766=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><em>raw766</em></textarea><title>t866</title><iframe srcdoc=\"<a>s766</a>\"></iframe>",
			"<embed src=\"open&#x866",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2372_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2372_2372;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><form method=\"dialog\"><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s872\"></slot></template></form></dialog>",
			"<div data-m376=\"&#xD83D;&#xDEA7;&#xDFFF;&#x11007d;&amp;&lt;&gt;&quot;&apos;\" data-n376=\"\u{0161}\u{2689}\u{1f6a7}\"></div>",
			"<track kind=\"subtitles\"/><data value=\"2372\">v872</data><link rel=\"preload\" href=\"/p.css\"/><input type=\"month\"/><meta name=\"format-detection\"/>",
			"<svg><g><circle cx=\"7\" cy=\"7\" r=\"4\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r772=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><code>raw772</code></textarea><title>t872</title><iframe srcdoc=\"<span>s772</span>\"></iframe>",
			"<embed src=\"open&#x872",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2378_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2378_2378;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s878\"></slot></template></dialog></section>",
			"<div data-m377=\"&#xD83D;&#xDEA8;&#xDFFE;&#x11007e;&amp;&lt;&gt;&quot;&apos;\" data-n377=\"\u{0163}\u{268a}\u{1f6a8}\"></div>",
			"<area shape=\"circle\"/><data value=\"2378\">v878</data><link rel=\"preload\" href=\"/q.js\"/><input type=\"email\"/><meta name=\"generator\"/>",
			"<svg><g><ellipse cx=\"8\" cy=\"5\" rx=\"5\" ry=\"3\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r778=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw778</kbd></textarea><title>t878</title><iframe srcdoc=\"<dfn>s778</dfn>\"></iframe>",
			"<embed src=\"open&#x878",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2384_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2384_2384;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s884\"></slot></template></dialog></article>",
			"<div data-m378=\"&#xD83D;&#xDEA9;&#xDFFF;&#x11007f;&amp;&lt;&gt;&quot;&apos;\" data-n378=\"\u{0165}\u{268b}\u{1f6a9}\"></div>",
			"<wbr/><data value=\"2384\">v884</data><link rel=\"modulepreload\" href=\"/r.js\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"2\" y=\"3\" width=\"7\" height=\"5\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r784=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><var>raw784</var></textarea><title>t884</title><iframe srcdoc=\"<cite>s784</cite>\"></iframe>",
			"<embed src=\"open&#x884",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2390_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2390_2390;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s890\"></slot></template></dialog></aside>",
			"<div data-m379=\"&#xD83D;&#xDEAA;&#xDFF0;&#x110080;&amp;&lt;&gt;&quot;&apos;\" data-n379=\"\u{0167}\u{268c}\u{1f6aa}\"></div>",
			"<hr/><data value=\"2390\">v890</data><link rel=\"dns-prefetch\" href=\"/s.js\"/><input type=\"search\"/><meta name=\"keywords\"/>",
			"<svg><g><line x1=\"1\" y1=\"1\" x2=\"9\" y2=\"8\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r790=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><mark>raw790</mark></textarea><title>t890</title><iframe srcdoc=\"<abbr>s790</abbr>\"></iframe>",
			"<embed src=\"open&#x890",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2396_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2396_2396;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s896\"></slot></template></dialog></header>",
			"<div data-m380=\"&#xD83D;&#xDEAB;&#xDFF1;&#x110081;&amp;&lt;&gt;&quot;&apos;\" data-n380=\"\u{0169}\u{268d}\u{1f6ab}\"></div>",
			"<wbr/><data value=\"2396\">v896</data><link rel=\"preconnect\" href=\"/t.js\"/><input type=\"tel\"/><meta name=\"description\"/>",
			"<svg><g><polyline points=\"0,0 5,9 10,0\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r796=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><samp>raw796</samp></textarea><title>t896</title><iframe srcdoc=\"<time>s796</time>\"></iframe>",
			"<embed src=\"open&#x896",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2402_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2402_2402;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s902\"></slot></template></dialog></footer>",
			"<div data-m381=\"&#xD83D;&#xDEAC;&#xDFF2;&#x110082;&amp;&lt;&gt;&quot;&apos;\" data-n381=\"\u{016b}\u{268e}\u{1f6ac}\"></div>",
			"<br/><data value=\"2402\">v902</data><link rel=\"stylesheet\" href=\"/u.css\"/><input type=\"text\"/><meta name=\"robots\"/>",
			"<svg><g><polygon points=\"0,0 6,10 12,0\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r802=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw802</sub></textarea><title>t902</title><iframe srcdoc=\"<sup>s802</sup>\"></iframe>",
			"<embed src=\"open&#x902",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2408_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2408_2408;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s908\"></slot></template></dialog></main>",
			"<div data-m382=\"&#xD83D;&#xDEAD;&#xDFF3;&#x110083;&amp;&lt;&gt;&quot;&apos;\" data-n382=\"\u{016d}\u{268f}\u{1f6ad}\"></div>",
			"<col/><data value=\"2408\">v908</data><link rel=\"icon\" href=\"/v.ico\"/><input type=\"time\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"9\" cy=\"6\" rx=\"6\" ry=\"3\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r808=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><q>raw808</q></textarea><title>t908</title><iframe srcdoc=\"<s>s808</s>\"></iframe>",
			"<embed src=\"open&#x908",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2414_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2414_2414;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s914\"></slot></template></dialog></nav>",
			"<div data-m383=\"&#xD83D;&#xDEAE;&#xDFF4;&#x110084;&amp;&lt;&gt;&quot;&apos;\" data-n383=\"\u{016f}\u{2690}\u{1f6ae}\"></div>",
			"<source src=\"/w.mp4\"/><data value=\"2414\">v914</data><link rel=\"alternate\" href=\"/w.xml\"/><input type=\"week\"/><meta name=\"viewport\"/>",
			"<svg><g><rect x=\"3\" y=\"4\" width=\"6\" height=\"4\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r814=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><u>raw814</u></textarea><title>t914</title><iframe srcdoc=\"<b>s814</b>\"></iframe>",
			"<embed src=\"open&#x914",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2420_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2420_2420;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s920\"></slot></template></dialog></figure>",
			"<div data-m384=\"&#xD83D;&#xDEAF;&#xDFF5;&#x110085;&amp;&lt;&gt;&quot;&apos;\" data-n384=\"\u{0171}\u{2691}\u{1f6af}\"></div>",
			"<embed src=\"/x.swf\"/><data value=\"2420\">v920</data><link rel=\"manifest\" href=\"/x.json\"/><input type=\"color\"/><meta name=\"referrer\"/>",
			"<svg><g><line x1=\"2\" y1=\"2\" x2=\"8\" y2=\"8\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r820=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><i>raw820</i></textarea><title>t920</title><iframe srcdoc=\"<p>s820</p>\"></iframe>",
			"<embed src=\"open&#x920",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2426_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2426_2426;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary>s926</summary><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s926\"></slot></template></details>",
			"<div data-m385=\"&#xD83D;&#xDEB0;&#xDFF6;&#x110086;&amp;&lt;&gt;&quot;&apos;\" data-n385=\"\u{0173}\u{2692}\u{1f6b0}\"></div>",
			"<param name=\"p\" value=\"v\"/><data value=\"2426\">v926</data><link rel=\"canonical\" href=\"/y\"/><input type=\"date\"/><meta name=\"application-name\"/>",
			"<svg><g><use href=\"#s926\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r826=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><em>raw826</em></textarea><title>t926</title><iframe srcdoc=\"<a>s826</a>\"></iframe>",
			"<embed src=\"open&#x926",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2432_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2432_2432;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><form method=\"dialog\"><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s932\"></slot></template></form></dialog>",
			"<div data-m386=\"&#xD83D;&#xDEB1;&#xDFF7;&#x110087;&amp;&lt;&gt;&quot;&apos;\" data-n386=\"\u{0175}\u{2693}\u{1f6b1}\"></div>",
			"<track kind=\"descriptions\"/><data value=\"2432\">v932</data><link rel=\"preload\" href=\"/z.css\"/><input type=\"month\"/><meta name=\"format-detection\"/>",
			"<svg><g><circle cx=\"8\" cy=\"8\" r=\"5\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r832=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><code>raw832</code></textarea><title>t932</title><iframe srcdoc=\"<span>s832</span>\"></iframe>",
			"<embed src=\"open&#x932",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2438_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2438_2438;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s938\"></slot></template></dialog></section>",
			"<div data-m387=\"&#xD83D;&#xDEB2;&#xDFF8;&#x110088;&amp;&lt;&gt;&quot;&apos;\" data-n387=\"\u{0177}\u{2694}\u{1f6b2}\"></div>",
			"<area shape=\"poly\"/><data value=\"2438\">v938</data><link rel=\"modulepreload\" href=\"/a.js\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><polygon points=\"0,0 7,9 14,0\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r838=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw838</kbd></textarea><title>t938</title><iframe srcdoc=\"<dfn>s838</dfn>\"></iframe>",
			"<embed src=\"open&#x938",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2444_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2444_2444;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s944\"></slot></template></dialog></article>",
			"<div data-m388=\"&#xD83D;&#xDEB3;&#xDFF9;&#x110089;&amp;&lt;&gt;&quot;&apos;\" data-n388=\"\u{0179}\u{2695}\u{1f6b3}\"></div>",
			"<wbr/><data value=\"2444\">v944</data><link rel=\"dns-prefetch\" href=\"/b.js\"/><input type=\"search\"/><meta name=\"keywords\"/>",
			"<svg><g><polyline points=\"0,0 8,8 16,0\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r844=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><var>raw844</var></textarea><title>t944</title><iframe srcdoc=\"<cite>s844</cite>\"></iframe>",
			"<embed src=\"open&#x944",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2450_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2450_2450;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s950\"></slot></template></dialog></aside>",
			"<div data-m389=\"&#xD83D;&#xDEB4;&#xDFFA;&#x11008a;&amp;&lt;&gt;&quot;&apos;\" data-n389=\"\u{017b}\u{2696}\u{1f6b4}\"></div>",
			"<hr/><data value=\"2450\">v950</data><link rel=\"canonical\" href=\"/c\"/><input type=\"tel\"/><meta name=\"description\"/>",
			"<svg><g><rect x=\"4\" y=\"5\" width=\"5\" height=\"3\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r850=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><mark>raw850</mark></textarea><title>t950</title><iframe srcdoc=\"<abbr>s850</abbr>\"></iframe>",
			"<embed src=\"open&#x950",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2456_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2456_2456;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s956\"></slot></template></dialog></main>",
			"<div data-m390=\"&#xD83D;&#xDEB5;&#xDFFB;&#x11008b;&amp;&lt;&gt;&quot;&apos;\" data-n390=\"\u{017d}\u{2697}\u{1f6b5}\"></div>",
			"<col/><data value=\"2456\">v956</data><link rel=\"icon\" href=\"/d.ico\"/><input type=\"time\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"6\" rx=\"4\" ry=\"2\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r856=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><q>raw856</q></textarea><title>t956</title><iframe srcdoc=\"<s>s856</s>\"></iframe>",
			"<embed src=\"open&#x956",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2462_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2462_2462;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s962\"></slot></template></dialog></header>",
			"<div data-m391=\"&#xD83D;&#xDEB6;&#xDFFC;&#x11008c;&amp;&lt;&gt;&quot;&apos;\" data-n391=\"\u{017f}\u{2698}\u{1f6b6}\"></div>",
			"<wbr/><data value=\"2462\">v962</data><link rel=\"preconnect\" href=\"/e.js\"/><input type=\"search\"/><meta name=\"keywords\"/>",
			"<svg><g><line x1=\"0\" y1=\"1\" x2=\"8\" y2=\"9\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r862=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><samp>raw862</samp></textarea><title>t962</title><iframe srcdoc=\"<time>s862</time>\"></iframe>",
			"<embed src=\"open&#x962",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2468_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2468_2468;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s968\"></slot></template></dialog></figure>",
			"<div data-m392=\"&#xD83D;&#xDEB7;&#xDFFD;&#x11008d;&amp;&lt;&gt;&quot;&apos;\" data-n392=\"\u{0181}\u{2699}\u{1f6b7}\"></div>",
			"<embed src=\"/f.swf\"/><data value=\"2468\">v968</data><link rel=\"manifest\" href=\"/f.json\"/><input type=\"color\"/><meta name=\"referrer\"/>",
			"<svg><g><text x=\"2\" y=\"8\" fill=\"currentcolor\">s968</text></g></svg>",
			"<script>const r868=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><i>raw868</i></textarea><title>t968</title><iframe srcdoc=\"<p>s868</p>\"></iframe>",
			"<embed src=\"open&#x968",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2474_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2474_2474;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary>s974</summary><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s974\"></slot></template></details>",
			"<div data-m393=\"&#xD83D;&#xDEB8;&#xDFFE;&#x11008e;&amp;&lt;&gt;&quot;&apos;\" data-n393=\"\u{0183}\u{269a}\u{1f6b8}\"></div>",
			"<param name=\"p\" value=\"v\"/><data value=\"2474\">v974</data><link rel=\"alternate\" href=\"/g.xml\"/><input type=\"date\"/><meta name=\"application-name\"/>",
			"<svg><g><use href=\"#s974\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r874=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><em>raw874</em></textarea><title>t974</title><iframe srcdoc=\"<a>s874</a>\"></iframe>",
			"<embed src=\"open&#x974",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2480_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2480_2480;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><form method=\"dialog\"><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s980\"></slot></template></form></dialog>",
			"<div data-m394=\"&#xD83D;&#xDEB9;&#xDFFF;&#x11008f;&amp;&lt;&gt;&quot;&apos;\" data-n394=\"\u{0185}\u{269b}\u{1f6b9}\"></div>",
			"<track kind=\"chapters\"/><data value=\"2480\">v980</data><link rel=\"preload\" href=\"/h.css\"/><input type=\"week\"/><meta name=\"format-detection\"/>",
			"<svg><g><circle cx=\"9\" cy=\"9\" r=\"6\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r880=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><code>raw880</code></textarea><title>t980</title><iframe srcdoc=\"<span>s880</span>\"></iframe>",
			"<embed src=\"open&#x980",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2486_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2486_2486;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s986\"></slot></template></dialog></section>",
			"<div data-m395=\"&#xD83D;&#xDEBA;&#xDFF0;&#x110090;&amp;&lt;&gt;&quot;&apos;\" data-n395=\"\u{0187}\u{269c}\u{1f6ba}\"></div>",
			"<area shape=\"rect\"/><data value=\"2486\">v986</data><link rel=\"modulepreload\" href=\"/i.js\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"5\" y=\"6\" width=\"4\" height=\"3\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r886=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><kbd>raw886</kbd></textarea><title>t986</title><iframe srcdoc=\"<cite>s886</cite>\"></iframe>",
			"<embed src=\"open&#x986",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2492_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2492_2492;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s992\"></slot></template></dialog></nav>",
			"<div data-m396=\"&#xD83D;&#xDEBB;&#xDFF1;&#x110091;&amp;&lt;&gt;&quot;&apos;\" data-n396=\"\u{0189}\u{269d}\u{1f6bb}\"></div>",
			"<source src=\"/j.mp4\"/><data value=\"2492\">v992</data><link rel=\"dns-prefetch\" href=\"/j.js\"/><input type=\"email\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"7\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r892=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><u>raw892</u></textarea><title>t992</title><iframe srcdoc=\"<b>s892</b>\"></iframe>",
			"<embed src=\"open&#x992",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2498_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2498_2498;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s998\"></slot></template></dialog></article>",
			"<div data-m397=\"&#xD83D;&#xDEBC;&#xDFF2;&#x110092;&amp;&lt;&gt;&quot;&apos;\" data-n397=\"\u{018b}\u{269e}\u{1f6bc}\"></div>",
			"<wbr/><data value=\"2498\">v998</data><link rel=\"modulepreload\" href=\"/k.js\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><polygon points=\"0,0 5,8 10,0\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r898=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><var>raw898</var></textarea><title>t998</title><iframe srcdoc=\"<cite>s898</cite>\"></iframe>",
			"<embed src=\"open&#x998",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2504_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2504_2504;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s004\"></slot></template></dialog></footer>",
			"<div data-m398=\"&#xD83D;&#xDEBD;&#xDFF3;&#x110093;&amp;&lt;&gt;&quot;&apos;\" data-n398=\"\u{018d}\u{269f}\u{1f6bd}\"></div>",
			"<br/><data value=\"2504\">v004</data><link rel=\"stylesheet\" href=\"/m.css\"/><input type=\"text\"/><meta name=\"robots\"/>",
			"<svg><g><rect x=\"1\" y=\"3\" width=\"7\" height=\"5\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r904=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw904</sub></textarea><title>t004</title><iframe srcdoc=\"<sup>s904</sup>\"></iframe>",
			"<embed src=\"open&#x004",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2510_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2510_2510;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s010\"></slot></template></dialog></header>",
			"<span data-m404=\"&#xD83D;&#xDECE;&#xDFF3;&#x110099;&amp;&lt;&gt;&quot;&apos;\" data-n404=\"\u{0193}\u{26a5}\u{1f6ce}\"></span>",
			"<hr/><data value=\"2510\">v010</data><link rel=\"preload\" href=\"/n.js\"/><input type=\"email\"/><meta name=\"viewport\"/>",
			"<svg><g><circle cx=\"4\" cy=\"6\" r=\"9\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r910=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><b>raw910</b></textarea><title>t010</title><iframe srcdoc=\"<i>s910</i>\"></iframe>",
			"<object data=\"open&#x010",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2516_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2516_2516;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s016\"></slot></template></dialog></main>",
			"<em data-m410=\"&#xD83D;&#xDED4;&#xDFF3;&#x11009F;&amp;&lt;&gt;&quot;&apos;\" data-n410=\"\u{0199}\u{26ab}\u{1f6d4}\"></em>",
			"<wbr/><data value=\"2516\">v016</data><link rel=\"modulepreload\" href=\"/p.js\"/><input type=\"url\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"7\" rx=\"8\" ry=\"4\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r916=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw916</u></textarea><title>t016</title><iframe srcdoc=\"<s>s916</s>\"></iframe>",
			"<param name=\"open&#x016",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2522_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2522_2522;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s022\"></slot></template></dialog></nav>",
			"<strong data-m416=\"&#xD83D;&#xDEDA;&#xDFF3;&#x1100A5;&amp;&lt;&gt;&quot;&apos;\" data-n416=\"\u{019f}\u{26b1}\u{1f6da}\"></strong>",
			"<area shape=\"rect\" coords=\"0,0,1,1\"/><data value=\"2522\">v022</data><link rel=\"icon\" href=\"/q.ico\"/><input type=\"tel\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"1\" y1=\"2\" x2=\"9\" y2=\"8\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r922=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><q>raw922</q></textarea><title>t022</title><iframe srcdoc=\"<p>s922</p>\"></iframe>",
			"<track src=\"open&#x022",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2528_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2528_2528;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s028\"></slot></template></dialog></section>",
			"<small data-m422=\"&#xD83D;&#xDEE0;&#xDFF3;&#x1100AB;&amp;&lt;&gt;&quot;&apos;\" data-n422=\"\u{01a5}\u{26b7}\u{1f6e0}\"></small>",
			"<col span=\"2\"/><data value=\"2528\">v028</data><link rel=\"dns-prefetch\" href=\"//r.example\"/><input type=\"date\"/><meta name=\"theme-color\"/>",
			"<svg><g><polyline points=\"0,0 5,3 9,1\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r928=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><cite>raw928</cite></textarea><title>t028</title><iframe srcdoc=\"<kbd>s928</kbd>\"></iframe>",
			"<source src=\"open&#x028",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2534_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2534_2534;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s034\"></slot></template></dialog></article>",
			"<mark data-m428=\"&#xD83D;&#xDEE6;&#xDFF3;&#x1100B1;&amp;&lt;&gt;&quot;&apos;\" data-n428=\"\u{01ab}\u{26bd}\u{1f6e6}\"></mark>",
			"<img alt=\"2534\"/><data value=\"2534\">v034</data><link rel=\"canonical\" href=\"/s\"/><input type=\"time\"/><meta name=\"generator\"/>",
			"<svg><g><polygon points=\"0,0 8,0 4,7\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r934=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw934</samp></textarea><title>t034</title><iframe srcdoc=\"<var>s934</var>\"></iframe>",
			"<area href=\"open&#x034",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2540_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2540_2540;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s040\"></slot></template></dialog></aside>",
			"<code data-m434=\"&#xD83D;&#xDEEC;&#xDFF3;&#x1100B7;&amp;&lt;&gt;&quot;&apos;\" data-n434=\"\u{01b1}\u{26c3}\u{1f6ec}\"></code>",
			"<br/><data value=\"2540\">v040</data><link rel=\"alternate\" href=\"/t.xml\"/><input type=\"month\"/><meta name=\"keywords\"/>",
			"<svg><g><path d=\"M0 0 L6 4 L9 1 Z\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r940=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><time>raw940</time></textarea><title>t040</title><iframe srcdoc=\"<abbr>s940</abbr>\"></iframe>",
			"<link href=\"open&#x040",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2546_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2546_2546;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s046\"></slot></template></dialog></footer>",
			"<kbd data-m440=\"&#xD83D;&#xDEF2;&#xDFF3;&#x1100BD;&amp;&lt;&gt;&quot;&apos;\" data-n440=\"\u{01b7}\u{26c9}\u{1f6f2}\"></kbd>",
			"<hr/><data value=\"2546\">v046</data><link rel=\"stylesheet\" href=\"/u.css\"/><input type=\"week\"/><meta name=\"referrer\"/>",
			"<svg><g><rect x=\"2\" y=\"5\" width=\"8\" height=\"6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r946=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><dfn>raw946</dfn></textarea><title>t046</title><iframe srcdoc=\"<del>s946</del>\"></iframe>",
			"<meta content=\"open&#x046",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2552_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2552_2552;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s052\"></slot></template></dialog></header>",
			"<span data-m446=\"&#xD83D;&#xDEF8;&#xDFF3;&#x1100C3;&amp;&lt;&gt;&quot;&apos;\" data-n446=\"\u{01bd}\u{26cf}\u{1f6f8}\"></span>",
			"<wbr/><data value=\"2552\">v052</data><link rel=\"preload\" href=\"/v.js\"/><input type=\"color\"/><meta name=\"robots\"/>",
			"<svg><g><circle cx=\"6\" cy=\"8\" r=\"5\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r952=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw952</sub></textarea><title>t052</title><iframe srcdoc=\"<sup>s952</sup>\"></iframe>",
			"<embed src=\"open&#x052",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2558_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2558_2558;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s058\"></slot></template></dialog></main>",
			"<em data-m452=\"&#xD83D;&#xDEFE;&#xDFF3;&#x1100C9;&amp;&lt;&gt;&quot;&apos;\" data-n452=\"\u{01c3}\u{26d5}\u{1f6fe}\"></em>",
			"<area shape=\"circle\" coords=\"4,4,2\"/><data value=\"2558\">v058</data><link rel=\"modulepreload\" href=\"/w.js\"/><input type=\"range\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"5\" rx=\"6\" ry=\"2\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r958=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><b>raw958</b></textarea><title>t058</title><iframe srcdoc=\"<i>s958</i>\"></iframe>",
			"<object data=\"open&#x058",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2564_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2564_2564;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s064\"></slot></template></dialog></nav>",
			"<strong data-m458=\"&#xD83D;&#xDF04;&#xDFF3;&#x1100CF;&amp;&lt;&gt;&quot;&apos;\" data-n458=\"\u{01c9}\u{26db}\u{1f704}\"></strong>",
			"<br/><data value=\"2564\">v064</data><link rel=\"icon\" href=\"/x.ico\"/><input type=\"number\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"2\" y1=\"3\" x2=\"8\" y2=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r964=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw964</u></textarea><title>t064</title><iframe srcdoc=\"<s>s964</s>\"></iframe>",
			"<param name=\"open&#x064",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2570_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2570_2570;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s070\"></slot></template></dialog></section>",
			"<small data-m464=\"&#xD83D;&#xDF0A;&#xDFF3;&#x1100D5;&amp;&lt;&gt;&quot;&apos;\" data-n464=\"\u{01cf}\u{26e1}\u{1f70a}\"></small>",
			"<col span=\"3\"/><data value=\"2570\">v070</data><link rel=\"dns-prefetch\" href=\"//y.example\"/><input type=\"search\"/><meta name=\"theme-color\"/>",
			"<svg><g><polyline points=\"0,0 4,6 9,2\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r970=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><q>raw970</q></textarea><title>t070</title><iframe srcdoc=\"<p>s970</p>\"></iframe>",
			"<track src=\"open&#x070",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2576_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2576_2576;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s076\"></slot></template></dialog></article>",
			"<mark data-m470=\"&#xD83D;&#xDF10;&#xDFF3;&#x1100DB;&amp;&lt;&gt;&quot;&apos;\" data-n470=\"\u{01d5}\u{26e7}\u{1f710}\"></mark>",
			"<img alt=\"2576\"/><data value=\"2576\">v076</data><link rel=\"canonical\" href=\"/z\"/><input type=\"datetime-local\"/><meta name=\"generator\"/>",
			"<svg><g><polygon points=\"0,0 7,0 3,6\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r976=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw976</samp></textarea><title>t076</title><iframe srcdoc=\"<var>s976</var>\"></iframe>",
			"<area href=\"open&#x076",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2582_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2582_2582;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s082\"></slot></template></dialog></aside>",
			"<code data-m476=\"&#xD83D;&#xDF16;&#xDFF3;&#x1100E1;&amp;&lt;&gt;&quot;&apos;\" data-n476=\"\u{01db}\u{26ed}\u{1f716}\"></code>",
			"<wbr/><data value=\"2582\">v082</data><link rel=\"alternate\" href=\"/a.xml\"/><input type=\"password\"/><meta name=\"keywords\"/>",
			"<svg><g><path d=\"M0 0 L5 5 L9 0 Z\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r982=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><time>raw982</time></textarea><title>t082</title><iframe srcdoc=\"<abbr>s982</abbr>\"></iframe>",
			"<link href=\"open&#x082",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2588_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2588_2588;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s088\"></slot></template></dialog></footer>",
			"<kbd data-m482=\"&#xD83D;&#xDF1C;&#xDFF3;&#x1100E7;&amp;&lt;&gt;&quot;&apos;\" data-n482=\"\u{01e1}\u{26f3}\u{1f71c}\"></kbd>",
			"<hr/><data value=\"2588\">v088</data><link rel=\"stylesheet\" href=\"/b.css\"/><input type=\"radio\"/><meta name=\"referrer\"/>",
			"<svg><g><rect x=\"3\" y=\"4\" width=\"6\" height=\"5\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r988=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><dfn>raw988</dfn></textarea><title>t088</title><iframe srcdoc=\"<del>s988</del>\"></iframe>",
			"<meta content=\"open&#x088",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2594_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2594_2594;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s094\"></slot></template></dialog></header>",
			"<span data-m488=\"&#xD83D;&#xDF22;&#xDFF3;&#x1100ED;&amp;&lt;&gt;&quot;&apos;\" data-n488=\"\u{01e7}\u{26f9}\u{1f722}\"></span>",
			"<wbr/><data value=\"2594\">v094</data><link rel=\"preload\" href=\"/c.js\"/><input type=\"checkbox\"/><meta name=\"robots\"/>",
			"<svg><g><circle cx=\"5\" cy=\"7\" r=\"6\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r994=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw994</sub></textarea><title>t094</title><iframe srcdoc=\"<sup>s994</sup>\"></iframe>",
			"<embed src=\"open&#x094",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2600_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2600_2600;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s100\"></slot></template></dialog></main>",
			"<em data-m494=\"&#xD83D;&#xDF28;&#xDFF3;&#x1100F3;&amp;&lt;&gt;&quot;&apos;\" data-n494=\"\u{01ed}\u{26ff}\u{1f728}\"></em>",
			"<area shape=\"poly\" coords=\"0,0,5,0,2,4\"/><data value=\"2600\">v100</data><link rel=\"modulepreload\" href=\"/d.js\"/><input type=\"submit\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"4\" cy=\"6\" rx=\"7\" ry=\"3\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1000=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><b>raw1000</b></textarea><title>t100</title><iframe srcdoc=\"<i>s1000</i>\"></iframe>",
			"<object data=\"open&#x100",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2606_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2606_2606;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s106\"></slot></template></dialog></nav>",
			"<strong data-m500=\"&#xD83D;&#xDF2E;&#xDFF3;&#x1100F9;&amp;&lt;&gt;&quot;&apos;\" data-n500=\"\u{01f3}\u{2705}\u{1f72e}\"></strong>",
			"<br/><data value=\"2606\">v106</data><link rel=\"icon\" href=\"/e.ico\"/><input type=\"reset\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"1\" y1=\"4\" x2=\"8\" y2=\"9\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1006=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw1006</u></textarea><title>t106</title><iframe srcdoc=\"<s>s1006</s>\"></iframe>",
			"<param name=\"open&#x106",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2612_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2612_2612;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s112\"></slot></template></dialog></section>",
			"<small data-m506=\"&#xD83D;&#xDF34;&#xDFF3;&#x1100FF;&amp;&lt;&gt;&quot;&apos;\" data-n506=\"\u{01f9}\u{270b}\u{1f734}\"></small>",
			"<col span=\"4\"/><data value=\"2612\">v112</data><link rel=\"dns-prefetch\" href=\"//f.example\"/><input type=\"image\"/><meta name=\"theme-color\"/>",
			"<svg><g><polyline points=\"0,0 3,7 9,3\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1012=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><q>raw1012</q></textarea><title>t112</title><iframe srcdoc=\"<p>s1012</p>\"></iframe>",
			"<track src=\"open&#x112",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2618_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2618_2618;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s118\"></slot></template></dialog></article>",
			"<mark data-m512=\"&#xD83D;&#xDF3A;&#xDFF3;&#x110105;&amp;&lt;&gt;&quot;&apos;\" data-n512=\"\u{01ff}\u{2711}\u{1f73a}\"></mark>",
			"<img alt=\"2618\"/><data value=\"2618\">v118</data><link rel=\"canonical\" href=\"/g\"/><input type=\"button\"/><meta name=\"generator\"/>",
			"<svg><g><polygon points=\"0,0 9,0 5,8\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1018=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw1018</samp></textarea><title>t118</title><iframe srcdoc=\"<var>s1018</var>\"></iframe>",
			"<area href=\"open&#x118",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2624_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2624_2624;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s124\"></slot></template></dialog></aside>",
			"<code data-m518=\"&#xD83D;&#xDF40;&#xDFF3;&#x11010B;&amp;&lt;&gt;&quot;&apos;\" data-n518=\"\u{0205}\u{2717}\u{1f740}\"></code>",
			"<wbr/><data value=\"2624\">v124</data><link rel=\"alternate\" href=\"/h.xml\"/><input type=\"hidden\"/><meta name=\"keywords\"/>",
			"<svg><g><path d=\"M0 0 L4 7 L9 2 Z\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1024=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><time>raw1024</time></textarea><title>t124</title><iframe srcdoc=\"<abbr>s1024</abbr>\"></iframe>",
			"<link href=\"open&#x124",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2630_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2630_2630;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s130\"></slot></template></dialog></footer>",
			"<kbd data-m524=\"&#xD83D;&#xDF46;&#xDFF3;&#x110111;&amp;&lt;&gt;&quot;&apos;\" data-n524=\"\u{020b}\u{271d}\u{1f746}\"></kbd>",
			"<hr/><data value=\"2630\">v130</data><link rel=\"stylesheet\" href=\"/j.css\"/><input type=\"file\"/><meta name=\"referrer\"/>",
			"<svg><g><rect x=\"1\" y=\"5\" width=\"7\" height=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1030=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1030</dfn></textarea><title>t130</title><iframe srcdoc=\"<del>s1030</del>\"></iframe>",
			"<meta content=\"open&#x130",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2636_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2636_2636;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s136\"></slot></template></dialog></header>",
			"<span data-m530=\"&#xD83D;&#xDF4C;&#xDFF3;&#x110117;&amp;&lt;&gt;&quot;&apos;\" data-n530=\"\u{0211}\u{2723}\u{1f74c}\"></span>",
			"<wbr/><data value=\"2636\">v136</data><link rel=\"preload\" href=\"/k.js\"/><input type=\"text\"/><meta name=\"robots\"/>",
			"<svg><g><circle cx=\"4\" cy=\"7\" r=\"8\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1036=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw1036</sub></textarea><title>t136</title><iframe srcdoc=\"<sup>s1036</sup>\"></iframe>",
			"<embed src=\"open&#x136",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2642_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2642_2642;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s142\"></slot></template></dialog></main>",
			"<em data-m536=\"&#xD83D;&#xDF52;&#xDFF3;&#x11011D;&amp;&lt;&gt;&quot;&apos;\" data-n536=\"\u{0217}\u{2729}\u{1f752}\"></em>",
			"<area shape=\"rect\" coords=\"1,1,4,4\"/><data value=\"2642\">v142</data><link rel=\"modulepreload\" href=\"/m.js\"/><input type=\"email\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"6\" rx=\"7\" ry=\"2\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1042=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><b>raw1042</b></textarea><title>t142</title><iframe srcdoc=\"<i>s1042</i>\"></iframe>",
			"<object data=\"open&#x142",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2648_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2648_2648;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s148\"></slot></template></dialog></nav>",
			"<strong data-m542=\"&#xD83D;&#xDF58;&#xDFF3;&#x110123;&amp;&lt;&gt;&quot;&apos;\" data-n542=\"\u{021d}\u{272f}\u{1f758}\"></strong>",
			"<area shape=\"circle\" coords=\"2,2,3\"/><data value=\"2648\">v148</data><link rel=\"icon\" href=\"/n.ico\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"2\" y1=\"3\" x2=\"9\" y2=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1048=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw1048</u></textarea><title>t148</title><iframe srcdoc=\"<s>s1048</s>\"></iframe>",
			"<param name=\"open&#x148",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2654_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2654_2654;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s154\"></slot></template></dialog></section>",
			"<small data-m548=\"&#xD83D;&#xDF5E;&#xDFF3;&#x110129;&amp;&lt;&gt;&quot;&apos;\" data-n548=\"\u{0223}\u{2735}\u{1f75e}\"></small>",
			"<col span=\"5\"/><data value=\"2654\">v154</data><link rel=\"dns-prefetch\" href=\"//p.example\"/><input type=\"tel\"/><meta name=\"theme-color\"/>",
			"<svg><g><polyline points=\"0,0 5,8 9,4\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1054=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><q>raw1054</q></textarea><title>t154</title><iframe srcdoc=\"<p>s1054</p>\"></iframe>",
			"<track src=\"open&#x154",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2660_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2660_2660;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s160\"></slot></template></dialog></article>",
			"<mark data-m554=\"&#xD83D;&#xDF64;&#xDFF3;&#x11012F;&amp;&lt;&gt;&quot;&apos;\" data-n554=\"\u{0229}\u{273b}\u{1f764}\"></mark>",
			"<img alt=\"2660\"/><data value=\"2660\">v160</data><link rel=\"canonical\" href=\"/q\"/><input type=\"time\"/><meta name=\"generator\"/>",
			"<svg><g><polygon points=\"0,0 8,0 4,9\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1060=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw1060</samp></textarea><title>t160</title><iframe srcdoc=\"<var>s1060</var>\"></iframe>",
			"<area href=\"open&#x160",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2666_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2666_2666;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s166\"></slot></template></dialog></footer>",
			"<kbd data-m560=\"&#xD83D;&#xDF6A;&#xDFF3;&#x110135;&amp;&lt;&gt;&quot;&apos;\" data-n560=\"\u{022f}\u{2741}\u{1f76a}\"></kbd>",
			"<hr/><data value=\"2666\">v166</data><link rel=\"stylesheet\" href=\"/r.css\"/><input type=\"date\"/><meta name=\"referrer\"/>",
			"<svg><g><rect x=\"2\" y=\"6\" width=\"8\" height=\"5\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1066=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1066</dfn></textarea><title>t166</title><iframe srcdoc=\"<del>s1066</del>\"></iframe>",
			"<meta content=\"open&#x166",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2672_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2672_2672;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s172\"></slot></template></dialog></header>",
			"<span data-m566=\"&#xD83D;&#xDF70;&#xDFF3;&#x11013B;&amp;&lt;&gt;&quot;&apos;\" data-n566=\"\u{0235}\u{2747}\u{1f770}\"></span>",
			"<wbr/><data value=\"2672\">v172</data><link rel=\"preload\" href=\"/s.js\"/><input type=\"month\"/><meta name=\"robots\"/>",
			"<svg><g><circle cx=\"5\" cy=\"8\" r=\"6\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1072=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><sub>raw1072</sub></textarea><title>t172</title><iframe srcdoc=\"<sup>s1072</sup>\"></iframe>",
			"<embed src=\"open&#x172",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2678_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2678_2678;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s178\"></slot></template></dialog></nav>",
			"<strong data-m572=\"&#xD83D;&#xDF76;&#xDFF3;&#x110141;&amp;&lt;&gt;&quot;&apos;\" data-n572=\"\u{023b}\u{274d}\u{1f776}\"></strong>",
			"<br/><data value=\"2678\">v178</data><link rel=\"icon\" href=\"/t.ico\"/><input type=\"week\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"1\" y1=\"5\" x2=\"8\" y2=\"9\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1078=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw1078</u></textarea><title>t178</title><iframe srcdoc=\"<s>s1078</s>\"></iframe>",
			"<param name=\"open&#x178",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2684_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2684_2684;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s184\"></slot></template></dialog></aside>",
			"<em data-m578=\"&#xD83D;&#xDF7C;&#xDFF9;&#x110147;&amp;&lt;&gt;&quot;&apos;\" data-n578=\"\u{0241}\u{2753}\u{1f77c}\"></em>",
			"<hr/><data value=\"2684\">v184</data><link rel=\"preload\" href=\"/t.css\"/><input type=\"month\"/><meta name=\"robots\"/>",
			"<svg><g><rect x=\"1\" y=\"4\" width=\"9\" height=\"6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1084=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><b>raw1084</b></textarea><title>t184</title><iframe srcdoc=\"<i>s1084</i>\"></iframe>",
			"<track label=\"open&#x184",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2690_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2690_2690;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s190\"></slot></template></dialog></header>",
			"<mark data-m584=\"&#xD83D;&#xDF82;&#xDFFF;&#x11014D;&amp;&lt;&gt;&quot;&apos;\" data-n584=\"\u{0247}\u{2759}\u{1f782}\"></mark>",
			"<wbr/><data value=\"2690\">v190</data><link rel=\"modulepreload\" href=\"/t.js\"/><input type=\"time\"/><meta name=\"description\"/>",
			"<svg><g><circle cx=\"5\" cy=\"5\" r=\"4\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1090=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><em>raw1090</em></textarea><title>t190</title><iframe srcdoc=\"<b>s1090</b>\"></iframe>",
			"<source src=\"open&#x190",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2696_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2696_2696;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s196\"></slot></template></dialog></footer>",
			"<code data-m590=\"&#xD83D;&#xDF88;&#xE005;&amp;&lt;&gt;&quot;&apos;\" data-n590=\"\u{024d}\u{275f}\u{1f788}\"></code>",
			"<col/><data value=\"2696\">v196</data><link rel=\"stylesheet\" href=\"/t.css\"/><input type=\"date\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"5\" rx=\"4\" ry=\"2\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1096=\"</script><noscript></noscript>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><i>raw1096</i></textarea><title>t196</title><iframe srcdoc=\"<u>s1096</u>\"></iframe>",
			"<area alt=\"open&#x196",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2702_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2702_2702;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s202\"></slot></template></dialog></article>",
			"<kbd data-m596=\"&#xD83D;&#xDF8E;&#xE00B;&amp;&lt;&gt;&quot;&apos;\" data-n596=\"\u{0253}\u{2765}\u{1f78e}\"></kbd>",
			"<img src=\"/a.png\"/><data value=\"2702\">v202</data><link rel=\"dns-prefetch\" href=\"//t.example\"/><input type=\"time\"/><meta name=\"theme-color\"/>",
			"<svg><g><polyline points=\"1,1 5,4 9,1\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1102=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><s>raw1102</s></textarea><title>t202</title><iframe srcdoc=\"<em>s1102</em>\"></iframe>",
			"<embed src=\"open&#x202",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2708_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2708_2708;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s208\"></slot></template></dialog></main>",
			"<samp data-m602=\"&#xD83D;&#xDF94;&#xE011;&amp;&lt;&gt;&quot;&apos;\" data-n602=\"\u{0259}\u{276b}\u{1f794}\"></samp>",
			"<base href=\"/x\"/><data value=\"2708\">v208</data><link rel=\"preconnect\" href=\"https://t.example\"/><input type=\"tel\"/><meta name=\"referrer\"/>",
			"<svg><g><polygon points=\"1,5 4,1 9,5\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1108=\"</script><noscript></noscript>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><q>raw1108</q></textarea><title>t208</title><iframe srcdoc=\"<p>s1108</p>\"></iframe>",
			"<param name=\"open&#x208",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2714_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2714_2714;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s214\"></slot></template></dialog></section>",
			"<var data-m608=\"&#xD83D;&#xDF9A;&#xE017;&amp;&lt;&gt;&quot;&apos;\" data-n608=\"\u{025f}\u{2771}\u{1f79a}\"></var>",
			"<source src=\"/v.mp4\"/><data value=\"2714\">v214</data><link rel=\"canonical\" href=\"https://t.example/\"/><input type=\"url\"/><meta name=\"generator\"/>",
			"<svg><g><path d=\"M1 1 L9 1 L5 8 Z\" stroke=\"crimson\" fill=\"none\"/></g></svg>",
			"<script>const r1114=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><cite>raw1114</cite></textarea><title>t214</title><iframe srcdoc=\"<small>s1114</small>\"></iframe>",
			"<track src=\"open&#x214",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2720_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2720_2720;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s220\"></slot></template></dialog></figure>",
			"<dfn data-m614=\"&#xD83D;&#xDFA0;&#xE01D;&amp;&lt;&gt;&quot;&apos;\" data-n614=\"\u{0265}\u{2777}\u{1f7a0}\"></dfn>",
			"<br/><data value=\"2720\">v220</data><link rel=\"manifest\" href=\"/app.webmanifest\"/><input type=\"email\"/><meta name=\"color-scheme\"/>",
			"<svg><g><rect x=\"2\" y=\"2\" width=\"8\" height=\"5\" stroke=\"indigo\" fill=\"none\"/></g></svg>",
			"<script>const r1120=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1120</abbr></textarea><title>t220</title><iframe srcdoc=\"<time>s1120</time>\"></iframe>",
			"<area shape=\"open&#x220",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2726_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2726_2726;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s226\"></slot></template></dialog></details>",
			"<sub data-m620=\"&#xD83D;&#xDFA6;&#xE023;&amp;&lt;&gt;&quot;&apos;\" data-n620=\"\u{026b}\u{277d}\u{1f7a6}\"></sub>",
			"<hr/><data value=\"2726\">v226</data><link rel=\"shortcut icon\" href=\"/f.ico\"/><input type=\"search\"/><meta name=\"application-name\"/>",
			"<svg><g><line x1=\"2\" y1=\"2\" x2=\"7\" y2=\"8\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1126=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><sup>raw1126</sup></textarea><title>t226</title><iframe srcdoc=\"<ins>s1126</ins>\"></iframe>",
			"<track kind=\"open&#x226",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2732_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2732_2732;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<summary><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s232\"></slot></template></dialog></summary>",
			"<sup data-m626=\"&#xD83D;&#xDFAC;&#xE029;&amp;&lt;&gt;&quot;&apos;\" data-n626=\"\u{0271}\u{2783}\u{1f7ac}\"></sup>",
			"<wbr/><data value=\"2732\">v232</data><link rel=\"alternate\" href=\"/rss.xml\"/><input type=\"range\"/><meta name=\"keywords\"/>",
			"<svg><g><circle cx=\"4\" cy=\"6\" r=\"3\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1132=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><sub>raw1132</sub></textarea><title>t232</title><iframe srcdoc=\"<del>s1132</del>\"></iframe>",
			"<source type=\"open&#x232",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2738_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2738_2738;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s238\"></slot></template></dialog>",
			"<kbd data-m632=\"&#xD83D;&#xDFB2;&#xE02F;&amp;&lt;&gt;&quot;&apos;\" data-n632=\"\u{0277}\u{2789}\u{1f7b2}\"></kbd>",
			"<col/><data value=\"2738\">v238</data><link rel=\"next\" href=\"/p2\"/><input type=\"color\"/><meta name=\"twitter:card\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"4\" rx=\"3\" ry=\"2\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1138=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><bdi>raw1138</bdi></textarea><title>t238</title><iframe srcdoc=\"<bdo>s1138</bdo>\"></iframe>",
			"<embed type=\"open&#x238",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2744_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2744_2744;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s244\"></slot></template></dialog></nav>",
			"<strong data-m638=\"&#xD83D;&#xDFB8;&#xE035;&amp;&lt;&gt;&quot;&apos;\" data-n638=\"\u{027d}\u{278f}\u{1f7b8}\"></strong>",
			"<img src=\"/b.png\"/><data value=\"2744\">v244</data><link rel=\"prev\" href=\"/p1\"/><input type=\"number\"/><meta name=\"format-detection\"/>",
			"<svg><g><polyline points=\"0,5 4,2 8,5\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1144=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><ruby>raw1144</ruby></textarea><title>t244</title><iframe srcdoc=\"<rt>s1144</rt>\"></iframe>",
			"<param value=\"open&#x244",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2750_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2750_2750;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s250\"></slot></template></dialog></aside>",
			"<em data-m644=\"&#xD83D;&#xDFBE;&#xE03B;&amp;&lt;&gt;&quot;&apos;\" data-n644=\"\u{0283}\u{2795}\u{1f7be}\"></em>",
			"<hr/><data value=\"2750\">v250</data><link rel=\"icon\" href=\"/i.png\"/><input type=\"password\"/><meta name=\"apple-mobile-web-app-capable\"/>",
			"<svg><g><polygon points=\"0,4 5,1 9,4\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1150=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><samp>raw1150</samp></textarea><title>t250</title><iframe srcdoc=\"<kbd>s1150</kbd>\"></iframe>",
			"<track default label=\"open&#x250",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2756_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2756_2756;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s256\"></slot></template></dialog></header>",
			"<mark data-m650=\"&#xD83D;&#xDFC4;&#xE041;&amp;&lt;&gt;&quot;&apos;\" data-n650=\"\u{0289}\u{279b}\u{1f7c4}\"></mark>",
			"<wbr/><data value=\"2756\">v256</data><link rel=\"modulepreload\" href=\"/m.js\"/><input type=\"time\"/><meta name=\"rating\"/>",
			"<svg><g><rect x=\"1\" y=\"1\" width=\"6\" height=\"6\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1156=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><var>raw1156</var></textarea><title>t256</title><iframe srcdoc=\"<dfn>s1156</dfn>\"></iframe>",
			"<area alt=\"open&#x256",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2762_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2762_2762;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s262\"></slot></template></dialog></footer>",
			"<code data-m656=\"&#xD83D;&#xDFCA;&#xE047;&amp;&lt;&gt;&quot;&apos;\" data-n656=\"\u{028f}\u{27a1}\u{1f7ca}\"></code>",
			"<col/><data value=\"2762\">v262</data><link rel=\"stylesheet\" href=\"/s.css\"/><input type=\"date\"/><meta name=\"subject\"/>",
			"<svg><g><circle cx=\"6\" cy=\"4\" r=\"3\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1162=\"</script><noscript></noscript>\";</script><style>legend{content:\"</style>\"}</style>",
			"<textarea><cite>raw1162</cite></textarea><title>t262</title><iframe srcdoc=\"<abbr>s1162</abbr>\"></iframe>",
			"<base target=\"open&#x262",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2768_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2768_2768;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s268\"></slot></template></dialog></article>",
			"<q data-m662=\"&#xD83D;&#xDFD0;&#xE04D;&amp;&lt;&gt;&quot;&apos;\" data-n662=\"\u{0295}\u{27a7}\u{1f7d0}\"></q>",
			"<img src=\"/c.png\"/><data value=\"2768\">v268</data><link rel=\"dns-prefetch\" href=\"//cdn.example\"/><input type=\"week\"/><meta name=\"author\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"5\" rx=\"4\" ry=\"2\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1168=\"</script><noscript></noscript>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><del>raw1168</del></textarea><title>t268</title><iframe srcdoc=\"<ins>s1168</ins>\"></iframe>",
			"<embed width=\"open&#x268",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2774_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2774_2774;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s274\"></slot></template></dialog></main>",
			"<samp data-m668=\"&#xD83D;&#xDFD6;&#xE053;&amp;&lt;&gt;&quot;&apos;\" data-n668=\"\u{029b}\u{27ad}\u{1f7d6}\"></samp>",
			"<base href=\"/y\"/><data value=\"2774\">v274</data><link rel=\"preconnect\" href=\"https://api.example\"/><input type=\"tel\"/><meta name=\"referrer\"/>",
			"<svg><g><path d=\"M0 0 L8 0 L4 7 Z\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1174=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><ins>raw1174</ins></textarea><title>t274</title><iframe srcdoc=\"<del>s1174</del>\"></iframe>",
			"<source media=\"open&#x274",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2780_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2780_2780;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s280\"></slot></template></dialog></section>",
			"<var data-m674=\"&#xD83D;&#xDFDC;&#xE059;&amp;&lt;&gt;&quot;&apos;\" data-n674=\"\u{02a1}\u{27b3}\u{1f7dc}\"></var>",
			"<source src=\"/a.mp4\"/><data value=\"2780\">v280</data><link rel=\"canonical\" href=\"https://c.example/\"/><input type=\"url\"/><meta name=\"robots\"/>",
			"<svg><g><rect x=\"3\" y=\"1\" width=\"5\" height=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1180=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1180</abbr></textarea><title>t280</title><iframe srcdoc=\"<cite>s1180</cite>\"></iframe>",
			"<track srclang=\"open&#x280",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2786_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2786_2786;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s286\"></slot></template></dialog></figure>",
			"<dfn data-m680=\"&#xD83D;&#xDFE2;&#xE05F;&amp;&lt;&gt;&quot;&apos;\" data-n680=\"\u{02a7}\u{27b9}\u{1f7e2}\"></dfn>",
			"<br/><data value=\"2786\">v286</data><link rel=\"manifest\" href=\"/m.json\"/><input type=\"email\"/><meta name=\"description\"/>",
			"<svg><g><line x1=\"0\" y1=\"4\" x2=\"8\" y2=\"4\" stroke=\"crimson\" fill=\"none\"/></g></svg>",
			"<script>const r1186=\"</script><noscript></noscript>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><time>raw1186</time></textarea><title>t286</title><iframe srcdoc=\"<data>s1186</data>\"></iframe>",
			"<area coords=\"open&#x286",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2792_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2792_2792;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s292\"></slot></template></dialog></details>",
			"<sub data-m686=\"&#xD83D;&#xDFE8;&#xE065;&amp;&lt;&gt;&quot;&apos;\" data-n686=\"\u{02ad}\u{27bf}\u{1f7e8}\"></sub>",
			"<hr/><data value=\"2792\">v292</data><link rel=\"shortcut icon\" href=\"/s.ico\"/><input type=\"search\"/><meta name=\"application-name\"/>",
			"<svg><g><polyline points=\"0,6 4,1 8,6\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1192=\"</script><noscript></noscript>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><sup>raw1192</sup></textarea><title>t292</title><iframe srcdoc=\"<dfn>s1192</dfn>\"></iframe>",
			"<track srclang=\"open&#x292",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2798_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2798_2798;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<summary><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s298\"></slot></template></dialog></summary>",
			"<sup data-m692=\"&#xD83D;&#xDFEE;&#xE06B;&amp;&lt;&gt;&quot;&apos;\" data-n692=\"\u{02b3}\u{27c5}\u{1f7ee}\"></sup>",
			"<wbr/><data value=\"2798\">v298</data><link rel=\"alternate\" href=\"/feed.atom\"/><input type=\"range\"/><meta name=\"keywords\"/>",
			"<svg><g><circle cx=\"3\" cy=\"6\" r=\"2\" stroke=\"indigo\" fill=\"none\"/></g></svg>",
			"<script>const r1198=\"</script><noscript></noscript>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><sub>raw1198</sub></textarea><title>t298</title><iframe srcdoc=\"<ins>s1198</ins>\"></iframe>",
			"<source sizes=\"open&#x298",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2804_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2804_2804;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s304\"></slot></template></dialog>",
			"<kbd data-m698=\"&#xD83D;&#xDFF4;&#xE071;&amp;&lt;&gt;&quot;&apos;\" data-n698=\"\u{02b9}\u{27cb}\u{1f7f4}\"></kbd>",
			"<col/><data value=\"2804\">v304</data><link rel=\"next\" href=\"/p3\"/><input type=\"color\"/><meta name=\"twitter:site\"/>",
			"<svg><g><ellipse cx=\"4\" cy=\"4\" rx=\"3\" ry=\"2\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1204=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><bdi>raw1204</bdi></textarea><title>t304</title><iframe srcdoc=\"<bdo>s1204</bdo>\"></iframe>",
			"<embed height=\"open&#x304",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2810_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2810_2810;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s310\"></slot></template></dialog></nav>",
			"<strong data-m704=\"&#xD83D;&#xDFFA;&#xE077;&amp;&lt;&gt;&quot;&apos;\" data-n704=\"\u{02bf}\u{27d1}\u{1f7fa}\"></strong>",
			"<img src=\"/d.png\"/><data value=\"2810\">v310</data><link rel=\"prev\" href=\"/p0\"/><input type=\"number\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"1,5 4,0 8,5\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1210=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><ruby>raw1210</ruby></textarea><title>t310</title><iframe srcdoc=\"<rt>s1210</rt>\"></iframe>",
			"<param name=\"open&#x310",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2816_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2816_2816;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s316\"></slot></template></dialog></aside>",
			"<em data-m710=\"&#xD83D;&#xE000;&#xE07D;&amp;&lt;&gt;&quot;&apos;\" data-n710=\"\u{02c5}\u{27d7}\u{1f800}\"></em>",
			"<hr/><data value=\"2816\">v316</data><link rel=\"icon\" href=\"/j.png\"/><input type=\"password\"/><meta name=\"referrer\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"4\" rx=\"2\" ry=\"2\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1216=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><samp>raw1216</samp></textarea><title>t316</title><iframe srcdoc=\"<kbd>s1216</kbd>\"></iframe>",
			"<track label=\"open&#x316",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2822_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2822_2822;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s322\"></slot></template></dialog></header>",
			"<mark data-m716=\"&#xD83D;&#xE006;&#xE083;&amp;&lt;&gt;&quot;&apos;\" data-n716=\"\u{02cb}\u{27dd}\u{1f806}\"></mark>",
			"<wbr/><data value=\"2822\">v322</data><link rel=\"modulepreload\" href=\"/n.js\"/><input type=\"time\"/><meta name=\"rating\"/>",
			"<svg><g><rect x=\"0\" y=\"1\" width=\"5\" height=\"5\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1222=\"</script><noscript></noscript>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><var>raw1222</var></textarea><title>t322</title><iframe srcdoc=\"<dfn>s1222</dfn>\"></iframe>",
			"<area alt=\"open&#x322",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2828_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2828_2828;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s328\"></slot></template></dialog></footer>",
			"<code data-m722=\"&#xD83D;&#xE00C;&#xE089;&amp;&lt;&gt;&quot;&apos;\" data-n722=\"\u{02d1}\u{27e3}\u{1f80c}\"></code>",
			"<col/><data value=\"2828\">v328</data><link rel=\"stylesheet\" href=\"/t.css\"/><input type=\"date\"/><meta name=\"subject\"/>",
			"<svg><g><circle cx=\"5\" cy=\"3\" r=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1228=\"</script><noscript></noscript>\";</script><style>legend{content:\"</style>\"}</style>",
			"<textarea><cite>raw1228</cite></textarea><title>t328</title><iframe srcdoc=\"<abbr>s1228</abbr>\"></iframe>",
			"<base href=\"open&#x328",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2834_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2834_2834;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s334\"></slot></template></dialog></main>",
			"<samp data-m728=\"&#xD83D;&#xE012;&#xE08F;&amp;&lt;&gt;&quot;&apos;\" data-n728=\"\u{02d7}\u{27e9}\u{1f812}\"></samp>",
			"<base href=\"/z\"/><data value=\"2834\">v334</data><link rel=\"preconnect\" href=\"https://b.example\"/><input type=\"tel\"/><meta name=\"referrer\"/>",
			"<svg><g><path d=\"M0 1 L7 1 L3 6 Z\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1234=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><ins>raw1234</ins></textarea><title>t334</title><iframe srcdoc=\"<del>s1234</del>\"></iframe>",
			"<source media=\"open&#x334",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2840_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2840_2840;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s340\"></slot></template></dialog>",
			"<kbd data-m734=\"&#xD83D;&#xE018;&#xE095;&amp;&lt;&gt;&quot;&apos;\" data-n734=\"\u{02dd}\u{27ef}\u{1f818}\"></kbd>",
			"<col/><data value=\"2840\">v340</data><link rel=\"next\" href=\"/p4\"/><input type=\"color\"/><meta name=\"twitter:creator\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"4\" rx=\"3\" ry=\"2\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1240=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><bdi>raw1240</bdi></textarea><title>t340</title><iframe srcdoc=\"<bdo>s1240</bdo>\"></iframe>",
			"<embed src=\"open&#x340",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2846_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2846_2846;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s346\"></slot></template></dialog></nav>",
			"<strong data-m740=\"&#xD83D;&#xE01E;&#xE09B;&amp;&lt;&gt;&quot;&apos;\" data-n740=\"\u{02e3}\u{27f5}\u{1f81e}\"></strong>",
			"<img src=\"/e.png\"/><data value=\"2846\">v346</data><link rel=\"prev\" href=\"/p9\"/><input type=\"number\"/><meta name=\"description\"/>",
			"<svg><g><polyline points=\"0,4 4,1 8,4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1246=\"</script><noscript></noscript>\";</script><style>colgroup{content:\"</style>\"}</style>",
			"<textarea><ruby>raw1246</ruby></textarea><title>t346</title><iframe srcdoc=\"<rt>s1246</rt>\"></iframe>",
			"<param value=\"open&#x346",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2852_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2852_2852;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s352\"></slot></template></dialog></aside>",
			"<em data-m746=\"&#xD83D;&#xE024;&#xE0A1;&amp;&lt;&gt;&quot;&apos;\" data-n746=\"\u{02e9}\u{27fb}\u{1f824}\"></em>",
			"<hr/><data value=\"2852\">v352</data><link rel=\"icon\" href=\"/k.png\"/><input type=\"month\"/><meta name=\"apple-mobile-web-app-title\"/>",
			"<svg><g><line x1=\"1\" y1=\"2\" x2=\"7\" y2=\"6\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1252=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><samp>raw1252</samp></textarea><title>t352</title><iframe srcdoc=\"<kbd>s1252</kbd>\"></iframe>",
			"<track default kind=\"open&#x352",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2858_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2858_2858;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s358\"></slot></template></dialog></article>",
			"<strong data-m747=\"&#xD83E;&#xE025;&#xE0A2;&amp;&lt;&gt;&quot;&apos;\" data-n747=\"\u{02ea}\u{27fc}\u{1f825}\"></strong>",
			"<br/><time datetime=\"2027-01-01\">v358</time><link rel=\"preload\" as=\"font\" href=\"/f.woff2\"/><input type=\"week\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"9\" height=\"5\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r1258=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1258</kbd></textarea><title>t358</title><iframe srcdoc=\"<var>s1258</var>\"></iframe>",
			"<source media=\"open&#x358",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2864_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2864_2864;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s364\"></slot></template></dialog></section>",
			"<mark data-m748=\"&#xD83D;&#xE026;&#xE0A3;&amp;&lt;&gt;&quot;&apos;\" data-n748=\"\u{02eb}\u{27fd}\u{1f826}\"></mark>",
			"<wbr/><meter value=\"0.6\" min=\"0\" max=\"1\">v364</meter><link rel=\"modulepreload\" href=\"/m.js\"/><input type=\"color\"/><meta name=\"referrer\"/>",
			"<svg><g><circle cx=\"4\" cy=\"5\" r=\"3\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1264=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><cite>raw1264</cite></textarea><title>t364</title><iframe srcdoc=\"<code>s1264</code>\"></iframe>",
			"<param name=\"open&#x364",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2870_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2870_2870;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s370\"></slot></template></dialog></main>",
			"<small data-m749=\"&#xD83E;&#xE027;&#xE0A4;&amp;&lt;&gt;&quot;&apos;\" data-n749=\"\u{02ec}\u{27fe}\u{1f827}\"></small>",
			"<col/><progress value=\"42\" max=\"100\">v370</progress><link rel=\"dns-prefetch\" href=\"//a.example\"/><input type=\"range\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"4\" rx=\"4\" ry=\"2\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1270=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1270</abbr></textarea><title>t370</title><iframe srcdoc=\"<dfn>s1270</dfn>\"></iframe>",
			"<area shape=\"open&#x370",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2876_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2876_2876;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s376\"></slot></template></dialog></header>",
			"<span data-m750=\"&#xD83D;&#xE028;&#xE0A5;&amp;&lt;&gt;&quot;&apos;\" data-n750=\"\u{02ed}\u{27ff}\u{1f828}\"></span>",
			"<img src=\"/i.png\" alt=\"a\"/><output for=\"a b\">v376</output><link rel=\"preconnect\" href=\"https://b.example\"/><input type=\"time\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"0,0 5,1 2,6\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1276=\"</script><noscript></noscript>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><bdo dir=\"rtl\">raw1276</bdo></textarea><title>t376</title><iframe srcdoc=\"<sub >s1276</sub>\"></iframe>",
			"<embed type=\"open&#x376",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2882_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2882_2882;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s382\"></slot></template></dialog></footer>",
			"<code data-m751=\"&#xD83E;&#xE029;&#xE0A6;&amp;&lt;&gt;&quot;&apos;\" data-n751=\"\u{02ee}\u{2800}\u{1f829}\"></code>",
			"<hr/><label for=\"x\">v382</label><link rel=\"stylesheet\" href=\"/s.css\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"0,2 3,0 6,4\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1282=\"</script><noscript></noscript>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><q cite=\"https://a.example\">raw1282</q></textarea><title>t382</title><iframe srcdoc=\"<sup>s1282</sup>\"></iframe>",
			"<base href=\"open&#x382",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2888_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2888_2888;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s388\"></slot></template></dialog></nav>",
			"<var data-m752=\"&#xD83D;&#xE02A;&#xE0A7;&amp;&lt;&gt;&quot;&apos;\" data-n752=\"\u{02ef}\u{2801}\u{1f82a}\"></var>",
			"<wbr/><details open><summary>v388</summary></details><link rel=\"icon\" href=\"/f.svg\"/><input type=\"email\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M0 0 L4 2 L8 0 Z\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1288=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><small>raw1288</small></textarea><title>t388</title><iframe srcdoc=\"<bdi>s1288</bdi>\"></iframe>",
			"<link rel=\"open&#x388",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2894_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2894_2894;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s394\"></slot></template></dialog></figure>",
			"<samp data-m753=\"&#xD83E;&#xE02B;&#xE0A8;&amp;&lt;&gt;&quot;&apos;\" data-n753=\"\u{02f0}\u{2802}\u{1f82b}\"></samp>",
			"<col/><figcaption>v394</figcaption><link rel=\"preload\" as=\"script\" href=\"/a.js\"/><input type=\"tel\"/><meta name=\"keywords\"/>",
			"<svg><g><line x1=\"0\" y1=\"1\" x2=\"8\" y2=\"5\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1294=\"</script><noscript></noscript>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><mark>raw1294</mark></textarea><title>t394</title><iframe srcdoc=\"<rt>s1294</rt>\"></iframe>",
			"<meta content=\"open&#x394",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2900_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2900_2900;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s400\"></slot></template></dialog></details>",
			"<kbd data-m754=\"&#xD83D;&#xE02C;&#xE0A9;&amp;&lt;&gt;&quot;&apos;\" data-n754=\"\u{02f1}\u{2803}\u{1f82c}\"></kbd>",
			"<hr/><data value=\"2900\">v400</data><link rel=\"prefetch\" href=\"/p.json\"/><input type=\"search\"/><meta name=\"format-detection\"/>",
			"<svg><g><rect x=\"2\" y=\"3\" width=\"6\" height=\"4\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r1300=\"</script><noscript></noscript>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><cite>raw1300</cite></textarea><title>t400</title><iframe srcdoc=\"<rp>s1300</rp>\"></iframe>",
			"<input value=\"open&#x400",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2906_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2906_2906;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<summary><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s406\"></slot></template></dialog></summary>",
			"<abbr data-m755=\"&#xD83E;&#xE02D;&#xE0AA;&amp;&lt;&gt;&quot;&apos;\" data-n755=\"\u{02f2}\u{2804}\u{1f82d}\"></abbr>",
			"<br/><time datetime=\"2027-01-02\">v406</time><link rel=\"alternate\" href=\"/rss.xml\"/><input type=\"url\"/><meta name=\"twitter:card\"/>",
			"<svg><g><circle cx=\"6\" cy=\"2\" r=\"4\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1306=\"</script><noscript></noscript>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1306</dfn></textarea><title>t406</title><iframe srcdoc=\"<rt>s1306</rt>\"></iframe>",
			"<source srcset=\"open&#x406",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2912_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2912_2912;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><aside><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s412\"></slot></template></aside></dialog>",
			"<dfn data-m756=\"&#xD83D;&#xE02E;&#xE0AB;&amp;&lt;&gt;&quot;&apos;\" data-n756=\"\u{02f3}\u{2805}\u{1f82e}\"></dfn>",
			"<wbr/><meter value=\"0.2\" min=\"0\" max=\"1\">v412</meter><link rel=\"icon\" href=\"/icon.svg\"/><input type=\"number\"/><meta name=\"application-name\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"5\" rx=\"2\" ry=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1312=\"</script><noscript></noscript>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><small>raw1312</small></textarea><title>t412</title><iframe srcdoc=\"<rb>s1312</rb>\"></iframe>",
			"<track label=\"open&#x412",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2918_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2918_2918;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s418\"></slot></template></dialog></article>",
			"<em data-m757=\"&#xD83E;&#xE02F;&#xE0AC;&amp;&lt;&gt;&quot;&apos;\" data-n757=\"\u{02f4}\u{2806}\u{1f82f}\"></em>",
			"<hr/><output for=\"k\">v418</output><link rel=\"stylesheet\" href=\"/t.css\"/><input type=\"month\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"0\" y=\"0\" width=\"8\" height=\"3\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1318=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1318</kbd></textarea><title>t418</title><iframe srcdoc=\"<rtc>s1318</rtc>\"></iframe>",
			"<area href=\"open&#x418",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2924_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2924_2924;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s424\"></slot></template></dialog></section>",
			"<strong data-m758=\"&#xD83D;&#xE030;&#xE0AD;&amp;&lt;&gt;&quot;&apos;\" data-n758=\"\u{02f5}\u{2807}\u{1f830}\"></strong>",
			"<br/><progress value=\"17\" max=\"100\">v424</progress><link rel=\"modulepreload\" href=\"/mod.js\"/><input type=\"week\"/><meta name=\"referrer\"/>",
			"<svg><g><polygon points=\"1,0 6,3 2,7\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1324=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><cite>raw1324</cite></textarea><title>t424</title><iframe srcdoc=\"<ruby>s1324</ruby>\"></iframe>",
			"<embed src=\"open&#x424",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2930_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2930_2930;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s430\"></slot></template></dialog></main>",
			"<mark data-m759=\"&#xD83E;&#xE031;&#xE0AE;&amp;&lt;&gt;&quot;&apos;\" data-n759=\"\u{02f6}\u{2808}\u{1f831}\"></mark>",
			"<col/><label for=\"k\">v430</label><link rel=\"dns-prefetch\" href=\"//c.example\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><polyline points=\"1,1 4,0 7,5\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1330=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1330</abbr></textarea><title>t430</title><iframe srcdoc=\"<bdi>s1330</bdi>\"></iframe>",
			"<param value=\"open&#x430",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2936_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2936_2936;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s436\"></slot></template></dialog></header>",
			"<span data-m760=\"&#xD83D;&#xE032;&#xE0AF;&amp;&lt;&gt;&quot;&apos;\" data-n760=\"\u{02f7}\u{2809}\u{1f832}\"></span>",
			"<wbr/><meter value=\"0.9\" min=\"0\" max=\"1\">v436</meter><link rel=\"preconnect\" href=\"https://d.example\"/><input type=\"range\"/><meta name=\"viewport\"/>",
			"<svg><g><circle cx=\"5\" cy=\"3\" r=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1336=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><bdo dir=\"ltr\">raw1336</bdo></textarea><title>t436</title><iframe srcdoc=\"<sub >s1336</sub>\"></iframe>",
			"<img src=\"open&#x436",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2942_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2942_2942;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s442\"></slot></template></dialog></footer>",
			"<code data-m761=\"&#xD83E;&#xE033;&#xE0B0;&amp;&lt;&gt;&quot;&apos;\" data-n761=\"\u{02f8}\u{280a}\u{1f833}\"></code>",
			"<hr/><data value=\"2942\">v442</data><link rel=\"stylesheet\" href=\"/u.css\"/><input type=\"time\"/><meta name=\"robots\"/>",
			"<svg><g><line x1=\"2\" y1=\"0\" x2=\"6\" y2=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1342=\"</script><noscript></noscript>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><q cite=\"https://b.example\">raw1342</q></textarea><title>t442</title><iframe srcdoc=\"<sup>s1342</sup>\"></iframe>",
			"<base target=\"open&#x442",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2948_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2948_2948;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s448\"></slot></template></dialog></nav>",
			"<var data-m762=\"&#xD83D;&#xE034;&#xE0B1;&amp;&lt;&gt;&quot;&apos;\" data-n762=\"\u{02f9}\u{280b}\u{1f834}\"></var>",
			"<col/><details open><summary>v448</summary></details><link rel=\"icon\" href=\"/g.png\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M1 1 L5 3 L9 1 Z\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1348=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><small>raw1348</small></textarea><title>t448</title><iframe srcdoc=\"<rb>s1348</rb>\"></iframe>",
			"<link href=\"open&#x448",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2954_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2954_2954;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s454\"></slot></template></dialog></figure>",
			"<samp data-m763=\"&#xD83E;&#xE035;&#xE0B2;&amp;&lt;&gt;&quot;&apos;\" data-n763=\"\u{02fa}\u{280c}\u{1f835}\"></samp>",
			"<br/><figcaption>v454</figcaption><link rel=\"preload\" as=\"style\" href=\"/c.css\"/><input type=\"date\"/><meta name=\"keywords\"/>",
			"<svg><g><rect x=\"3\" y=\"1\" width=\"5\" height=\"6\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1354=\"</script><noscript></noscript>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><mark>raw1354</mark></textarea><title>t454</title><iframe srcdoc=\"<rt>s1354</rt>\"></iframe>",
			"<meta name=\"open&#x454",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2960_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2960_2960;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s460\"></slot></template></dialog></details>",
			"<kbd data-m764=\"&#xD83D;&#xE036;&#xE0B3;&amp;&lt;&gt;&quot;&apos;\" data-n764=\"\u{02fb}\u{280d}\u{1f836}\"></kbd>",
			"<hr/><data value=\"2960\">v460</data><link rel=\"prefetch\" href=\"/q.json\"/><input type=\"search\"/><meta name=\"format-detection\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"3\" rx=\"3\" ry=\"2\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r1360=\"</script><noscript></noscript>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><cite>raw1360</cite></textarea><title>t460</title><iframe srcdoc=\"<rp>s1360</rp>\"></iframe>",
			"<input name=\"open&#x460",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2966_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2966_2966;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<summary><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s466\"></slot></template></dialog></summary>",
			"<abbr data-m765=\"&#xD83E;&#xE037;&#xE0B4;&amp;&lt;&gt;&quot;&apos;\" data-n765=\"\u{02fc}\u{280e}\u{1f837}\"></abbr>",
			"<col/><time datetime=\"2027-01-03\">v466</time><link rel=\"alternate\" href=\"/atom.xml\"/><input type=\"tel\"/><meta name=\"twitter:title\"/>",
			"<svg><g><polygon points=\"0,1 4,0 7,5\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1366=\"</script><noscript></noscript>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1366</dfn></textarea><title>t466</title><iframe srcdoc=\"<rt>s1366</rt>\"></iframe>",
			"<source type=\"open&#x466",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2972_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2972_2972;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><article><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s472\"></slot></template></article></dialog>",
			"<dfn data-m766=\"&#xD83D;&#xE038;&#xE0B5;&amp;&lt;&gt;&quot;&apos;\" data-n766=\"\u{02fd}\u{280f}\u{1f838}\"></dfn>",
			"<br/><meter value=\"0.4\" min=\"0\" max=\"1\">v472</meter><link rel=\"icon\" href=\"/fav.ico\"/><input type=\"number\"/><meta name=\"application-name\"/>",
			"<svg><g><rect x=\"1\" y=\"1\" width=\"7\" height=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1372=\"</script><noscript></noscript>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><small>raw1372</small></textarea><title>t472</title><iframe srcdoc=\"<rb>s1372</rb>\"></iframe>",
			"<track kind=\"open&#x472",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2978_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2978_2978;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s478\"></slot></template></dialog></article>",
			"<em data-m767=\"&#xD83E;&#xE039;&#xE0B6;&amp;&lt;&gt;&quot;&apos;\" data-n767=\"\u{02fe}\u{2810}\u{1f839}\"></em>",
			"<wbr/><output for=\"m\">v478</output><link rel=\"stylesheet\" href=\"/v.css\"/><input type=\"month\"/><meta name=\"theme-color\"/>",
			"<svg><g><circle cx=\"3\" cy=\"4\" r=\"2\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1378=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1378</kbd></textarea><title>t478</title><iframe srcdoc=\"<rtc>s1378</rtc>\"></iframe>",
			"<area shape=\"open&#x478",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2984_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2984_2984;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s484\"></slot></template></dialog></section>",
			"<strong data-m768=\"&#xD83D;&#xE03A;&#xE0B7;&amp;&lt;&gt;&quot;&apos;\" data-n768=\"\u{02ff}\u{2811}\u{1f83a}\"></strong>",
			"<hr/><progress value=\"64\" max=\"100\">v484</progress><link rel=\"modulepreload\" href=\"/n.js\"/><input type=\"week\"/><meta name=\"referrer\"/>",
			"<svg><g><line x1=\"0\" y1=\"2\" x2=\"7\" y2=\"4\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1384=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><cite>raw1384</cite></textarea><title>t484</title><iframe srcdoc=\"<ruby>s1384</ruby>\"></iframe>",
			"<param name=\"open&#x484",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2990_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2990_2990;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s490\"></slot></template></dialog></main>",
			"<mark data-m769=\"&#xD83E;&#xE03B;&#xE0B8;&amp;&lt;&gt;&quot;&apos;\" data-n769=\"\u{0300}\u{2812}\u{1f83b}\"></mark>",
			"<wbr/><label for=\"p\">v490</label><link rel=\"dns-prefetch\" href=\"//d.example\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><polyline points=\"0,0 5,2 9,6\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1390=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1390</abbr></textarea><title>t490</title><iframe srcdoc=\"<bdi>s1390</bdi>\"></iframe>",
			"<embed type=\"open&#x490",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave2996_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x2996_2996;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s496\"></slot></template></dialog></header>",
			"<span data-m770=\"&#xD83D;&#xE03C;&#xE0B9;&amp;&lt;&gt;&quot;&apos;\" data-n770=\"\u{0301}\u{2813}\u{1f83c}\"></span>",
			"<hr/><meter value=\"0.5\" min=\"0\" max=\"1\">v496</meter><link rel=\"preconnect\" href=\"https://e.example\"/><input type=\"range\"/><meta name=\"viewport\"/>",
			"<svg><g><rect x=\"1\" y=\"3\" width=\"8\" height=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1396=\"</script><noscript></noscript>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><bdo dir=\"ltr\">raw1396</bdo></textarea><title>t496</title><iframe srcdoc=\"<sub>s1396</sub>\"></iframe>",
			"<img src=\"open&#x496",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3002_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3002_3002;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s502\"></slot></template></dialog></details>",
			"<kbd data-m771=\"&#xD83E;&#xE03D;&#xE0BA;&amp;&lt;&gt;&quot;&apos;\" data-n771=\"\u{0302}\u{2814}\u{1f83d}\"></kbd>",
			"<col/><data value=\"3002\">v502</data><link rel=\"prefetch\" href=\"/r.json\"/><input type=\"search\"/><meta name=\"format-detection\"/>",
			"<svg><g><ellipse cx=\"4\" cy=\"2\" rx=\"3\" ry=\"1\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r1402=\"</script><noscript></noscript>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><cite>raw1402</cite></textarea><title>t502</title><iframe srcdoc=\"<rp>s1402</rp>\"></iframe>",
			"<input type=\"open&#x502",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3008_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3008_3008;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<dialog open><header><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s508\"></slot></template></header></dialog>",
			"<dfn data-m772=\"&#xD83D;&#xE03E;&#xE0BB;&amp;&lt;&gt;&quot;&apos;\" data-n772=\"\u{0303}\u{2815}\u{1f83e}\"></dfn>",
			"<wbr/><meter value=\"0.7\" min=\"0\" max=\"1\">v508</meter><link rel=\"icon\" href=\"/site.ico\"/><input type=\"number\"/><meta name=\"application-name\"/>",
			"<svg><g><rect x=\"0\" y=\"2\" width=\"9\" height=\"3\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1408=\"</script><noscript></noscript>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><small>raw1408</small></textarea><title>t508</title><iframe srcdoc=\"<rb>s1408</rb>\"></iframe>",
			"<track srclang=\"open&#x508",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3014_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3014_3014;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s514\"></slot></template></dialog></article>",
			"<em data-m773=\"&#xD83E;&#xE03F;&#xE0BC;&amp;&lt;&gt;&quot;&apos;\" data-n773=\"\u{0304}\u{2816}\u{1f83f}\"></em>",
			"<hr/><output for=\"n\">v514</output><link rel=\"stylesheet\" href=\"/w.css\"/><input type=\"month\"/><meta name=\"theme-color\"/>",
			"<svg><g><circle cx=\"2\" cy=\"5\" r=\"1\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1414=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1414</kbd></textarea><title>t514</title><iframe srcdoc=\"<rtc>s1414</rtc>\"></iframe>",
			"<area coords=\"open&#x514",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3020_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3020_3020;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s520\"></slot></template></dialog></footer>",
			"<code data-m774=\"&#xD83D;&#xE040;&#xE0BD;&amp;&lt;&gt;&quot;&apos;\" data-n774=\"\u{0305}\u{2817}\u{1f840}\"></code>",
			"<col/><data value=\"3020\">v520</data><link rel=\"stylesheet\" href=\"/x.css\"/><input type=\"time\"/><meta name=\"robots\"/>",
			"<svg><g><line x1=\"1\" y1=\"2\" x2=\"5\" y2=\"8\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1420=\"</script><noscript></noscript>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><q cite=\"https://c.example\">raw1420</q></textarea><title>t520</title><iframe srcdoc=\"<sup>s1420</sup>\"></iframe>",
			"<base href=\"open&#x520",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3026_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3026_3026;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<nav><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s526\"></slot></template></dialog></nav>",
			"<var data-m775=\"&#xD83E;&#xE041;&#xE0BE;&amp;&lt;&gt;&quot;&apos;\" data-n775=\"\u{0306}\u{2818}\u{1f841}\"></var>",
			"<wbr/><details open><summary>v526</summary></details><link rel=\"icon\" href=\"/h.svg\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M0 1 L3 4 L7 0 Z\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1426=\"</script><noscript></noscript>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><small>raw1426</small></textarea><title>t526</title><iframe srcdoc=\"<rb>s1426</rb>\"></iframe>",
			"<link rel=\"open&#x526",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3032_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3032_3032;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s532\"></slot></template></dialog></figure>",
			"<samp data-m776=\"&#xD83E;&#xE042;&#xE0BF;&amp;&lt;&gt;&quot;&apos;\" data-n776=\"\u{0307}\u{2819}\u{1f842}\"></samp>",
			"<br/><figcaption>v532</figcaption><link rel=\"preload\" as=\"font\" href=\"/u.woff2\"/><input type=\"date\"/><meta name=\"keywords\"/>",
			"<svg><g><rect x=\"2\" y=\"0\" width=\"6\" height=\"5\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1432=\"</script><noscript></noscript>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><mark>raw1432</mark></textarea><title>t532</title><iframe srcdoc=\"<rt>s1432</rt>\"></iframe>",
			"<meta http-equiv=\"open&#x532",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3038_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3038_3038;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s538\"></slot></template></dialog></section>",
			"<strong data-m777=\"&#xD83E;&#xE043;&#xE0C0;&amp;&lt;&gt;&quot;&apos;\" data-n777=\"\u{0308}\u{281a}\u{1f843}\"></strong>",
			"<col/><progress value=\"81\" max=\"100\">v538</progress><link rel=\"modulepreload\" href=\"/o.js\"/><input type=\"week\"/><meta name=\"referrer\"/>",
			"<svg><g><circle cx=\"5\" cy=\"2\" r=\"3\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1438=\"</script><noscript></noscript>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><cite>raw1438</cite></textarea><title>t538</title><iframe srcdoc=\"<ruby>s1438</ruby>\"></iframe>",
			"<param value=\"open&#x538",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3044_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3044_3044;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><dialog open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s544\"></slot></template></dialog></main>",
			"<mark data-m778=\"&#xD83E;&#xE044;&#xE0C1;&amp;&lt;&gt;&quot;&apos;\" data-n778=\"\u{0309}\u{281b}\u{1f844}\"></mark>",
			"<hr/><label for=\"q\">v544</label><link rel=\"dns-prefetch\" href=\"//e.example\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><polyline points=\"0,2 4,1 8,5\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1444=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1444</abbr></textarea><title>t544</title><iframe srcdoc=\"<bdi>s1444</bdi>\"></iframe>",
			"<embed src=\"open&#x544",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3050_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3050_3050;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><details open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s550\"></slot></template></details></section>",
			"<span data-m784=\"&#xD83F;&#xE050;&#xE0D0;&amp;&lt;&gt;&quot;&apos;\" data-n784=\"\u{030a}\u{281c}\u{1f845}\"></span>",
			"<br/><label for=\"k\">v550</label><link rel=\"preconnect\" href=\"//f.example\"/><input type=\"range\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"1,1 5,2 9,6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1450=\"</script><style></style>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><code>raw1450</code></textarea><title>t550</title><iframe srcdoc=\"<bdo>s1450</bdo>\"></iframe>",
			"<track src=\"open&#x550",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3056_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3056_3056;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s556\"></slot></template></aside></article>",
			"<em data-m790=\"&#xD840;&#xE056;&#xE0D6;&amp;&lt;&gt;&quot;&apos;\" data-n790=\"\u{030b}\u{281d}\u{1f846}\"></em>",
			"<wbr/><label for=\"p\">v556</label><link rel=\"preload\" href=\"//g.example\"/><input type=\"date\"/><meta name=\"theme-color\"/>",
			"<svg><g><circle cx=\"4\" cy=\"5\" r=\"3\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1456=\"</script><title></title>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1456</kbd></textarea><title>t556</title><iframe srcdoc=\"<cite>s1456</cite>\"></iframe>",
			"<source src=\"open&#x556",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3062_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3062_3062;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s562\"></slot></template></nav></main>",
			"<strong data-m796=\"&#xD841;&#xE062;&#xE0E2;&amp;&lt;&gt;&quot;&apos;\" data-n796=\"\u{030c}\u{281e}\u{1f847}\"></strong>",
			"<img src=\"a\"/><label for=\"r\">v562</label><link rel=\"modulepreload\" href=\"//h.example\"/><input type=\"time\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"4\" rx=\"3\" ry=\"2\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1462=\"</script><textarea></textarea>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><samp>raw1462</samp></textarea><title>t562</title><iframe srcdoc=\"<dfn>s1462</dfn>\"></iframe>",
			"<input value=\"open&#x562",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3068_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3068_3068;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s568\"></slot></template></header></section>",
			"<code data-m802=\"&#xD842;&#xE068;&#xE0E8;&amp;&lt;&gt;&quot;&apos;\" data-n802=\"\u{030d}\u{281f}\u{1f848}\"></code>",
			"<col/><label for=\"s\">v568</label><link rel=\"stylesheet\" href=\"//i.example\"/><input type=\"week\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"8\" height=\"5\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r1468=\"</script><title></title>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><var>raw1468</var></textarea><title>t568</title><iframe srcdoc=\"<mark>s1468</mark>\"></iframe>",
			"<area href=\"open&#x568",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3074_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3074_3074;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s574\"></slot></template></figure></article>",
			"<kbd data-m808=\"&#xD843;&#xE074;&#xE0F4;&amp;&lt;&gt;&quot;&apos;\" data-n808=\"\u{030e}\u{2820}\u{1f849}\"></kbd>",
			"<hr/><label for=\"t\">v574</label><link rel=\"icon\" href=\"//j.example\"/><input type=\"month\"/><meta name=\"keywords\"/>",
			"<svg><g><line x1=\"0\" y1=\"1\" x2=\"7\" y2=\"4\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1474=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><cite>raw1474</cite></textarea><title>t574</title><iframe srcdoc=\"<samp>s1474</samp>\"></iframe>",
			"<base href=\"open&#x574",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3080_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3080_3080;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><footer id=\"f\"><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s580\"></slot></template></footer></main>",
			"<var data-m814=\"&#xD844;&#xE080;&#xE100;&amp;&lt;&gt;&quot;&apos;\" data-n814=\"\u{030f}\u{2821}\u{1f84a}\"></var>",
			"<wbr/><label for=\"u\">v580</label><link rel=\"alternate\" href=\"//k.example\"/><input type=\"search\"/><meta name=\"referrer\"/>",
			"<svg><g><path d=\"M0 0 L5 2 L8 6 Z\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1480=\"</script><textarea></textarea>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1480</dfn></textarea><title>t580</title><iframe srcdoc=\"<kbd>s1480</kbd>\"></iframe>",
			"<meta content=\"open&#x580",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3086_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3086_3086;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><section><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s586\"></slot></template></section></article>",
			"<dfn data-m820=\"&#xD845;&#xE086;&#xE106;&amp;&lt;&gt;&quot;&apos;\" data-n820=\"\u{0310}\u{2822}\u{1f84b}\"></dfn>",
			"<br/><label for=\"v\">v586</label><link rel=\"canonical\" href=\"//m.example\"/><input type=\"tel\"/><meta name=\"twitter:card\"/>",
			"<svg><g><polyline points=\"0,3 5,1 9,6\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1486=\"</script><title></title>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1486</abbr></textarea><title>t586</title><iframe srcdoc=\"<var>s1486</var>\"></iframe>",
			"<link href=\"open&#x586",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3092_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3092_3092;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s592\"></slot></template></details></main>",
			"<samp data-m826=\"&#xD846;&#xE092;&#xE112;&amp;&lt;&gt;&quot;&apos;\" data-n826=\"\u{0311}\u{2823}\u{1f84c}\"></samp>",
			"<wbr/><label for=\"w\">v592</label><link rel=\"dns-prefetch\" href=\"//n.example\"/><input type=\"url\"/><meta name=\"description\"/>",
			"<svg><g><polygon points=\"0,4 3,1 7,5 2,8\" stroke=\"violet\" fill=\"none\"/></g></svg>",
			"<script>const r1492=\"</script><style></style>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1492</kbd></textarea><title>t592</title><iframe srcdoc=\"<dfn>s1492</dfn>\"></iframe>",
			"<embed src=\"open&#x592",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3098_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3098_3098;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s598\"></slot></template></dialog></article>",
			"<var data-m832=\"&#xD847;&#xE098;&#xE118;&amp;&lt;&gt;&quot;&apos;\" data-n832=\"\u{0312}\u{2824}\u{1f84d}\"></var>",
			"<col/><label for=\"x\">v598</label><link rel=\"preconnect\" href=\"//o.example\"/><input type=\"email\"/><meta name=\"viewport\"/>",
			"<svg><g><circle cx=\"6\" cy=\"3\" r=\"4\" stroke=\"wheat\" fill=\"none\"/></g></svg>",
			"<script>const r1498=\"</script><title></title>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><cite>raw1498</cite></textarea><title>t598</title><iframe srcdoc=\"<samp>s1498</samp>\"></iframe>",
			"<param value=\"open&#x598",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3104_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3104_3104;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s604\"></slot></template></aside></section>",
			"<code data-m838=\"&#xD848;&#xE104;&#xE124;&amp;&lt;&gt;&quot;&apos;\" data-n838=\"\u{0313}\u{2825}\u{1f84e}\"></code>",
			"<wbr/><label for=\"y\">v604</label><link rel=\"preload\" href=\"//p.example\"/><input type=\"color\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"4\" cy=\"5\" rx=\"2\" ry=\"3\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1504=\"</script><textarea></textarea>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><var>raw1504</var></textarea><title>t604</title><iframe srcdoc=\"<cite>s1504</cite>\"></iframe>",
			"<source src=\"open&#x604",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3110_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3110_3110;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s610\"></slot></template></nav></main>",
			"<em data-m844=\"&#xD849;&#xE110;&#xE130;&amp;&lt;&gt;&quot;&apos;\" data-n844=\"\u{0314}\u{2826}\u{1f84f}\"></em>",
			"<hr/><label for=\"z\">v610</label><link rel=\"modulepreload\" href=\"//q.example\"/><input type=\"range\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"2\" y=\"3\" width=\"6\" height=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1510=\"</script><title></title>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><samp>raw1510</samp></textarea><title>t610</title><iframe srcdoc=\"<kbd>s1510</kbd>\"></iframe>",
			"<track src=\"open&#x610",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3116_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3116_3116;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s616\"></slot></template></header></article>",
			"<strong data-m850=\"&#xD84A;&#xE116;&#xE136;&amp;&lt;&gt;&quot;&apos;\" data-n850=\"\u{0315}\u{2827}\u{1f850}\"></strong>",
			"<br/><label for=\"a\">v616</label><link rel=\"stylesheet\" href=\"//r.example\"/><input type=\"time\"/><meta name=\"author\"/>",
			"<svg><g><line x1=\"1\" y1=\"2\" x2=\"6\" y2=\"5\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1516=\"</script><textarea></textarea>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1516</dfn></textarea><title>t616</title><iframe srcdoc=\"<var>s1516</var>\"></iframe>",
			"<area href=\"open&#x616",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3122_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3122_3122;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><footer id=\"g\"><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s622\"></slot></template></footer></section>",
			"<dfn data-m856=\"&#xD84B;&#xE122;&#xE142;&amp;&lt;&gt;&quot;&apos;\" data-n856=\"\u{0316}\u{2828}\u{1f851}\"></dfn>",
			"<col/><label for=\"b\">v622</label><link rel=\"canonical\" href=\"//s.example\"/><input type=\"week\"/><meta name=\"keywords\"/>",
			"<svg><g><polygon points=\"1,2 4,0 8,6 3,7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1522=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1522</abbr></textarea><title>t622</title><iframe srcdoc=\"<cite>s1522</cite>\"></iframe>",
			"<base href=\"open&#x622",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3128_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3128_3128;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><details open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s628\"></slot></template></details></article>",
			"<kbd data-m862=\"&#xD84C;&#xE128;&#xE148;&amp;&lt;&gt;&quot;&apos;\" data-n862=\"\u{0317}\u{2829}\u{1f852}\"></kbd>",
			"<wbr/><label for=\"c\">v628</label><link rel=\"icon\" href=\"//t.example\"/><input type=\"month\"/><meta name=\"referrer\"/>",
			"<svg><g><path d=\"M1 0 L6 2 L9 7 Z\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1528=\"</script><textarea></textarea>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><cite>raw1528</cite></textarea><title>t628</title><iframe srcdoc=\"<samp>s1528</samp>\"></iframe>",
			"<embed src=\"open&#x628",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3134_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3134_3134;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s634\"></slot></template></figure></main>",
			"<var data-m868=\"&#xD84D;&#xE134;&#xE154;&amp;&lt;&gt;&quot;&apos;\" data-n868=\"\u{0318}\u{282a}\u{1f853}\"></var>",
			"<hr/><label for=\"d\">v634</label><link rel=\"alternate\" href=\"//u.example\"/><input type=\"search\"/><meta name=\"description\"/>",
			"<svg><g><circle cx=\"5\" cy=\"4\" r=\"2\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1534=\"</script><title></title>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1534</kbd></textarea><title>t634</title><iframe srcdoc=\"<dfn>s1534</dfn>\"></iframe>",
			"<meta content=\"open&#x634",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3140_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3140_3140;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s640\"></slot></template></aside></article>",
			"<samp data-m874=\"&#xD84E;&#xE140;&#xE160;&amp;&lt;&gt;&quot;&apos;\" data-n874=\"\u{0319}\u{282b}\u{1f854}\"></samp>",
			"<wbr/><label for=\"e\">v640</label><link rel=\"dns-prefetch\" href=\"//v.example\"/><input type=\"url\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"5\" rx=\"2\" ry=\"4\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1540=\"</script><textarea></textarea>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><cite>raw1540</cite></textarea><title>t640</title><iframe srcdoc=\"<samp>s1540</samp>\"></iframe>",
			"<source src=\"open&#x640",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3146_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3146_3146;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s646\"></slot></template></nav></main>",
			"<strong data-m880=\"&#xD84F;&#xE146;&#xE166;&amp;&lt;&gt;&quot;&apos;\" data-n880=\"\u{031a}\u{282c}\u{1f855}\"></strong>",
			"<br/><label for=\"f\">v646</label><link rel=\"preload\" href=\"//w.example\"/><input type=\"time\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"0\" y=\"1\" width=\"9\" height=\"4\" stroke=\"violet\" fill=\"none\"/></g></svg>",
			"<script>const r1546=\"</script><title></title>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1546</dfn></textarea><title>t646</title><iframe srcdoc=\"<kbd>s1546</kbd>\"></iframe>",
			"<area href=\"open&#x646",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3152_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3152_3152;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s652\"></slot></template></aside></article>",
			"<code data-m886=\"&#xD850;&#xE152;&#xE172;&amp;&lt;&gt;&quot;&apos;\" data-n886=\"\u{031b}\u{282d}\u{1f856}\"></code>",
			"<wbr/><label for=\"g\">v652</label><link rel=\"modulepreload\" href=\"//x.example\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"2,1 6,3 1,7\" stroke=\"wheat\" fill=\"none\"/></g></svg>",
			"<script>const r1552=\"</script><textarea></textarea>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><var>raw1552</var></textarea><title>t652</title><iframe srcdoc=\"<cite>s1552</cite>\"></iframe>",
			"<track src=\"open&#x652",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3158_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3158_3158;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s658\"></slot></template></header></main>",
			"<dfn data-m892=\"&#xD851;&#xE158;&#xE178;&amp;&lt;&gt;&quot;&apos;\" data-n892=\"\u{031c}\u{282e}\u{1f857}\"></dfn>",
			"<col/><label for=\"h\">v658</label><link rel=\"stylesheet\" href=\"//y.example\"/><input type=\"time\"/><meta name=\"description\"/>",
			"<svg><g><circle cx=\"3\" cy=\"6\" r=\"2\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r1558=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1558</abbr></textarea><title>t658</title><iframe srcdoc=\"<var>s1558</var>\"></iframe>",
			"<area href=\"open&#x658",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3164_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3164_3164;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s664\"></slot></template></figure></article>",
			"<em data-m898=\"&#xD852;&#xE164;&#xE184;&amp;&lt;&gt;&quot;&apos;\" data-n898=\"\u{031d}\u{282f}\u{1f858}\"></em>",
			"<br/><label for=\"i\">v664</label><link rel=\"icon\" href=\"//z.example\"/><input type=\"week\"/><meta name=\"keywords\"/>",
			"<svg><g><rect x=\"1\" y=\"0\" width=\"7\" height=\"5\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1564=\"</script><textarea></textarea>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1564</kbd></textarea><title>t664</title><iframe srcdoc=\"<dfn>s1564</dfn>\"></iframe>",
			"<base href=\"open&#x664",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3170_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3170_3170;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><details open><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s670\"></slot></template></details></main>",
			"<var data-m904=\"&#xD853;&#xE170;&#xE190;&amp;&lt;&gt;&quot;&apos;\" data-n904=\"\u{031e}\u{2830}\u{1f859}\"></var>",
			"<hr/><label for=\"j\">v670</label><link rel=\"dns-prefetch\" href=\"//a.example\"/><input type=\"month\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"0,2 5,1 8,4 3,7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1570=\"</script><title></title>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><cite>raw1570</cite></textarea><title>t670</title><iframe srcdoc=\"<samp>s1570</samp>\"></iframe>",
			"<embed src=\"open&#x670",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3176_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3176_3176;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s676\"></slot></template></dialog></article>",
			"<kbd data-m910=\"&#xD854;&#xE176;&#xE196;&amp;&lt;&gt;&quot;&apos;\" data-n910=\"\u{031f}\u{2831}\u{1f85a}\"></kbd>",
			"<wbr/><label for=\"k\">v676</label><link rel=\"canonical\" href=\"//b.example\"/><input type=\"email\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"2\" rx=\"3\" ry=\"2\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1576=\"</script><textarea></textarea>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><abbr>raw1576</abbr></textarea><title>t676</title><iframe srcdoc=\"<kbd>s1576</kbd>\"></iframe>",
			"<param value=\"open&#x676",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3182_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3182_3182;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><footer id=\"h\"><template shadowrootmode=\"closed\" shadowrootserializable shadowrootslotassignment=\"named\"><slot name=\"s682\"></slot></template></footer></main>",
			"<samp data-m916=\"&#xD855;&#xE182;&#xE202;&amp;&lt;&gt;&quot;&apos;\" data-n916=\"\u{0320}\u{2832}\u{1f85b}\"></samp>",
			"<col/><label for=\"m\">v682</label><link rel=\"preload\" href=\"//c.example\"/><input type=\"url\"/><meta name=\"theme-color\"/>",
			"<svg><g><line x1=\"0\" y1=\"3\" x2=\"8\" y2=\"1\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1582=\"</script><title></title>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1582</dfn></textarea><title>t682</title><iframe srcdoc=\"<cite>s1582</cite>\"></iframe>",
			"<meta content=\"open&#x682",
			"</footer",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3188_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3188_3188;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s688\"></slot></template></header></article>",
			"<em data-m922=\"&#xD856;&#xE188;&#xE208;&amp;&lt;&gt;&quot;&apos;\" data-n922=\"\u{0321}\u{2833}\u{1f85c}\"></em>",
			"<wbr/><label for=\"n\">v688</label><link rel=\"stylesheet\" href=\"//d.example\"/><input type=\"time\"/><meta name=\"author\"/>",
			"<svg><g><rect x=\"3\" y=\"1\" width=\"5\" height=\"6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1588=\"</script><textarea></textarea>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1588</kbd></textarea><title>t688</title><iframe srcdoc=\"<var>s1588</var>\"></iframe>",
			"<area href=\"open&#x688",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3194_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3194_3194;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s694\"></slot></template></aside></section>",
			"<strong data-m928=\"&#xD857;&#xE194;&#xE214;&amp;&lt;&gt;&quot;&apos;\" data-n928=\"\u{0322}\u{2834}\u{1f85d}\"></strong>",
			"<hr/><label for=\"p\">v694</label><link rel=\"preload\" href=\"//e.example\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><circle cx=\"4\" cy=\"2\" r=\"3\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1594=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><samp>raw1594</samp></textarea><title>t694</title><iframe srcdoc=\"<dfn>s1594</dfn>\"></iframe>",
			"<source src=\"open&#x694",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3200_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3200_3200;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s700\"></slot></template></figure></main>",
			"<var data-m934=\"&#xD858;&#xE200;&#xE220;&amp;&lt;&gt;&quot;&apos;\" data-n934=\"\u{0323}\u{2835}\u{1f85e}\"></var>",
			"<wbr/><label for=\"q\">v700</label><link rel=\"icon\" href=\"//f.example\"/><input type=\"search\"/><meta name=\"robots\"/>",
			"<svg><g><polygon points=\"1,0 4,3 7,1 9,6\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1600=\"</script><textarea></textarea>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><kbd>raw1600</kbd></textarea><title>t700</title><iframe srcdoc=\"<cite>s1600</cite>\"></iframe>",
			"<base href=\"open&#x700",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3206_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3206_3206;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s706\"></slot></template></header></article>",
			"<code data-m940=\"&#xD859;&#xE206;&#xE226;&amp;&lt;&gt;&quot;&apos;\" data-n940=\"\u{0324}\u{2836}\u{1f85f}\"></code>",
			"<hr/><label for=\"r\">v706</label><link rel=\"preload\" href=\"//g.example\"/><input type=\"range\"/><meta name=\"author\"/>",
			"<svg><g><polyline points=\"0,2 3,5 6,1 9,4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1606=\"</script><title></title>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><pre>raw1606</pre></textarea><title>t706</title><iframe srcdoc=\"<samp>s1606</samp>\"></iframe>",
			"<area href=\"open&#x706",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3212_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3212_3212;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><nav><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s712\"></slot></template></nav></section>",
			"<mark data-m946=\"&#xD85A;&#xE20C;&#xE22C;&amp;&lt;&gt;&quot;&apos;\" data-n946=\"\u{0325}\u{2837}\u{1f860}\"></mark>",
			"<br/><label for=\"s\">v712</label><link rel=\"dns-prefetch\" href=\"//h.example\"/><input type=\"week\"/><meta name=\"keywords\"/>",
			"<svg><g><rect x=\"1\" y=\"3\" width=\"7\" height=\"5\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1612=\"</script><noscript></noscript>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><code>raw1612</code></textarea><title>t712</title><iframe srcdoc=\"<kbd>s1612</kbd>\"></iframe>",
			"<link href=\"open&#x712",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3218_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3218_3218;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><main><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s718\"></slot></template></main></aside>",
			"<span data-m952=\"&#xD85B;&#xE212;&#xE232;&amp;&lt;&gt;&quot;&apos;\" data-n952=\"\u{0326}\u{2838}\u{1f861}\"></span>",
			"<wbr/><label for=\"t\">v718</label><link rel=\"preconnect\" href=\"//j.example\"/><input type=\"month\"/><meta name=\"referrer\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"3\" rx=\"4\" ry=\"2\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1618=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><em>raw1618</em></textarea><title>t718</title><iframe srcdoc=\"<b>s1618</b>\"></iframe>",
			"<meta content=\"open&#x718",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3224_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3224_3224;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><article><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"manual\"><slot name=\"s724\"></slot></template></article></footer>",
			"<kbd data-m958=\"&#xD85C;&#xE218;&#xE238;&amp;&lt;&gt;&quot;&apos;\" data-n958=\"\u{0327}\u{2839}\u{1f862}\"></kbd>",
			"<col/><label for=\"u\">v724</label><link rel=\"stylesheet\" href=\"//k.example\"/><input type=\"time\"/><meta name=\"robots\"/>",
			"<svg><g><line x1=\"0\" y1=\"1\" x2=\"8\" y2=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1624=\"</script><title></title>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1624</i></textarea><title>t724</title><iframe srcdoc=\"<u>s1624</u>\"></iframe>",
			"<embed src=\"open&#x724",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3230_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3230_3230;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><dialog open><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s730\"></slot></template></dialog></header>",
			"<strong data-m964=\"&#xD85D;&#xE21E;&#xE23E;&amp;&lt;&gt;&quot;&apos;\" data-n964=\"\u{0328}\u{283a}\u{1f863}\"></strong>",
			"<area shape=\"rect\" coords=\"0,0,5,5\"/><label for=\"v\">v730</label><link rel=\"modulepreload\" href=\"//m.example\"/><input type=\"date\"/><meta name=\"viewport\"/>",
			"<svg><g><path d=\"M0 0 L6 2 L3 8 Z\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1630=\"</script><textarea></textarea>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><q>raw1630</q></textarea><title>t730</title><iframe srcdoc=\"<p>s1630</p>\"></iframe>",
			"<object data=\"open&#x730",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3236_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3236_3236;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s736\"></slot></template></section></main>",
			"<small data-m970=\"&#xD85E;&#xE224;&#xE244;&amp;&lt;&gt;&quot;&apos;\" data-n970=\"\u{0329}\u{283b}\u{1f864}\"></small>",
			"<img alt=\"3236\"/><label for=\"w\">v736</label><link rel=\"canonical\" href=\"//n.example\"/><input type=\"email\"/><meta name=\"generator\"/>",
			"<svg><g><circle cx=\"6\" cy=\"4\" r=\"5\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1636=\"</script><noscript></noscript>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><time>raw1636</time></textarea><title>t736</title><iframe srcdoc=\"<abbr>s1636</abbr>\"></iframe>",
			"<param name=\"open&#x736",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3242_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3242_3242;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s742\"></slot></template></aside></article>",
			"<var data-m976=\"&#xD85F;&#xE22A;&#xE24A;&amp;&lt;&gt;&quot;&apos;\" data-n976=\"\u{032a}\u{283c}\u{1f865}\"></var>",
			"<hr/><label for=\"x\">v742</label><link rel=\"alternate\" href=\"//p.example\"/><input type=\"url\"/><meta name=\"description\"/>",
			"<svg><g><polygon points=\"0,0 5,2 9,0 7,8\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1642=\"</script><style></style>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1642</dfn></textarea><title>t742</title><iframe srcdoc=\"<del>s1642</del>\"></iframe>",
			"<track src=\"open&#x742",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3248_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3248_3248;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s748\"></slot></template></header></aside>",
			"<code data-m982=\"&#xD860;&#xE230;&#xE250;&amp;&lt;&gt;&quot;&apos;\" data-n982=\"\u{032b}\u{283d}\u{1f866}\"></code>",
			"<wbr/><label for=\"y\">v748</label><link rel=\"manifest\" href=\"//q.example/app.webmanifest\"/><input type=\"tel\"/><meta name=\"color-scheme\"/>",
			"<svg><g><rect x=\"2\" y=\"1\" width=\"8\" height=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1648=\"</script><title></title>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><samp>raw1648</samp></textarea><title>t748</title><iframe srcdoc=\"<var>s1648</var>\"></iframe>",
			"<source src=\"open&#x748",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3254_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3254_3254;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s754\"></slot></template></nav></footer>",
			"<em data-m988=\"&#xD861;&#xE236;&#xE256;&amp;&lt;&gt;&quot;&apos;\" data-n988=\"\u{032c}\u{283e}\u{1f867}\"></em>",
			"<br/><label for=\"z\">v754</label><link rel=\"preload\" href=\"//r.example\"/><input type=\"checkbox\"/><meta name=\"author\"/>",
			"<svg><g><polyline points=\"1,1 4,6 8,2 9,7\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1654=\"</script><textarea></textarea>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><b>raw1654</b></textarea><title>t754</title><iframe srcdoc=\"<i>s1654</i>\"></iframe>",
			"<area shape=\"open&#x754",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3260_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3260_3260;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><main><template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s760\"></slot></template></main></header>",
			"<strong data-m994=\"&#xD862;&#xE23C;&#xE25C;&amp;&lt;&gt;&quot;&apos;\" data-n994=\"\u{032d}\u{283f}\u{1f868}\"></strong>",
			"<hr/><label for=\"a\">v760</label><link rel=\"stylesheet\" href=\"//s.example\"/><input type=\"radio\"/><meta name=\"referrer\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"5\" rx=\"6\" ry=\"2\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1660=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><u>raw1660</u></textarea><title>t760</title><iframe srcdoc=\"<s>s1660</s>\"></iframe>",
			"<meta content=\"open&#x760",
			"</main",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3266_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3266_3266;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><article><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s766\"></slot></template></article></section>",
			"<mark data-m1000=\"&#xD863;&#xE242;&#xE262;&amp;&lt;&gt;&quot;&apos;\" data-n1000=\"\u{032e}\u{2840}\u{1f869}\"></mark>",
			"<col span=\"3\"/><label for=\"b\">v766</label><link rel=\"icon\" href=\"//t.example\"/><input type=\"password\"/><meta name=\"keywords\"/>",
			"<svg><g><line x1=\"2\" y1=\"2\" x2=\"9\" y2=\"8\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1666=\"</script><style></style>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><cite>raw1666</cite></textarea><title>t766</title><iframe srcdoc=\"<small>s1666</small>\"></iframe>",
			"<embed src=\"open&#x766",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3272_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3272_3272;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s772\"></slot></template></aside></main>",
			"<small data-m1006=\"&#xD864;&#xE248;&#xE268;&amp;&lt;&gt;&quot;&apos;\" data-n1006=\"\u{032f}\u{2841}\u{1f86a}\"></small>",
			"<img alt=\"3272\"/><label for=\"c\">v772</label><link rel=\"dns-prefetch\" href=\"//u.example\"/><input type=\"submit\"/><meta name=\"robots\"/>",
			"<svg><g><circle cx=\"5\" cy=\"6\" r=\"4\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1672=\"</script><title></title>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><q>raw1672</q></textarea><title>t772</title><iframe srcdoc=\"<p>s1672</p>\"></iframe>",
			"<object data=\"open&#x772",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3278_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3278_3278;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><figure><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s778\"></slot></template></figure></article>",
			"<var data-m1012=\"&#xD865;&#xE24E;&#xE26E;&amp;&lt;&gt;&quot;&apos;\" data-n1012=\"\u{0330}\u{2842}\u{1f86b}\"></var>",
			"<wbr/><label for=\"d\">v778</label><link rel=\"preload\" href=\"//v.example\"/><input type=\"reset\"/><meta name=\"viewport\"/>",
			"<svg><g><polygon points=\"1,0 4,6 9,1 6,8\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1678=\"</script><textarea></textarea>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1678</dfn></textarea><title>t778</title><iframe srcdoc=\"<abbr>s1678</abbr>\"></iframe>",
			"<param name=\"open&#x778",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3284_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3284_3284;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><dialog open><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s784\"></slot></template></dialog></aside>",
			"<kbd data-m1018=\"&#xD866;&#xE254;&#xE274;&amp;&lt;&gt;&quot;&apos;\" data-n1018=\"\u{0331}\u{2843}\u{1f86c}\"></kbd>",
			"<hr/><label for=\"e\">v784</label><link rel=\"modulepreload\" href=\"//w.example\"/><input type=\"hidden\"/><meta name=\"author\"/>",
			"<svg><g><path d=\"M1 0 L5 7 L9 2 Z\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1684=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><time>raw1684</time></textarea><title>t784</title><iframe srcdoc=\"<del>s1684</del>\"></iframe>",
			"<track src=\"open&#x784",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3290_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3290_3290;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><header><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s790\"></slot></template></header></footer>",
			"<span data-m1024=\"&#xD867;&#xE25A;&#xE27A;&amp;&lt;&gt;&quot;&apos;\" data-n1024=\"\u{0332}\u{2844}\u{1f86d}\"></span>",
			"<col/><label for=\"f\">v790</label><link rel=\"icon\" href=\"//x.example\"/><input type=\"text\"/><meta name=\"description\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"8\" height=\"6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1690=\"</script><textarea></textarea>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><sub>raw1690</sub></textarea><title>t790</title><iframe srcdoc=\"<sup>s1690</sup>\"></iframe>",
			"<area href=\"open&#x790",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3296_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3296_3296;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s796\"></slot></template></section></main>",
			"<em data-m1030=\"&#xD868;&#xE260;&#xE280;&amp;&lt;&gt;&quot;&apos;\" data-n1030=\"\u{0333}\u{2845}\u{1f86e}\"></em>",
			"<area shape=\"circle\" coords=\"4,4,2\"/><label for=\"g\">v796</label><link rel=\"preload\" href=\"//y.example\"/><input type=\"email\"/><meta name=\"generator\"/>",
			"<svg><g><ellipse cx=\"4\" cy=\"5\" rx=\"7\" ry=\"3\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1696=\"</script><noscript></noscript>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><b>raw1696</b></textarea><title>t796</title><iframe srcdoc=\"<i>s1696</i>\"></iframe>",
			"<link href=\"open&#x796",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3302_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3302_3302;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><nav><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s802\"></slot></template></nav></article>",
			"<strong data-m1036=\"&#xD869;&#xE266;&#xE286;&amp;&lt;&gt;&quot;&apos;\" data-n1036=\"\u{0334}\u{2846}\u{1f86f}\"></strong>",
			"<br/><label for=\"h\">v802</label><link rel=\"stylesheet\" href=\"//z.example\"/><input type=\"url\"/><meta name=\"keywords\"/>",
			"<svg><g><polyline points=\"0,1 3,7 7,2 9,8\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1702=\"</script><style></style>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><code>raw1702</code></textarea><title>t802</title><iframe srcdoc=\"<kbd>s1702</kbd>\"></iframe>",
			"<meta content=\"open&#x802",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3308_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3308_3308;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><header><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s808\"></slot></template></header></section>",
			"<mark data-m1042=\"&#xD86A;&#xE26C;&#xE28C;&amp;&lt;&gt;&quot;&apos;\" data-n1042=\"\u{0335}\u{2847}\u{1f870}\"></mark>",
			"<col span=\"2\"/><label for=\"j\">v808</label><link rel=\"dns-prefetch\" href=\"//a.example\"/><input type=\"tel\"/><meta name=\"referrer\"/>",
			"<svg><g><circle cx=\"6\" cy=\"3\" r=\"4\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1708=\"</script><title></title>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><cite>raw1708</cite></textarea><title>t808</title><iframe srcdoc=\"<small>s1708</small>\"></iframe>",
			"<embed src=\"open&#x808",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3314_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3314_3314;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><template shadowrootmode=\"closed\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s814\"></slot></template></article></main>",
			"<var data-m1048=\"&#xD86B;&#xE272;&#xE292;&amp;&lt;&gt;&quot;&apos;\" data-n1048=\"\u{0336}\u{2848}\u{1f871}\"></var>",
			"<hr/><label for=\"k\">v814</label><link rel=\"canonical\" href=\"//b.example\"/><input type=\"time\"/><meta name=\"robots\"/>",
			"<svg><g><polygon points=\"1,0 5,4 9,1 6,8\" stroke=\"sienna\" fill=\"none\"/></g></svg>",
			"<script>const r1714=\"</script><textarea></textarea>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><dfn>raw1714</dfn></textarea><title>t814</title><iframe srcdoc=\"<del>s1714</del>\"></iframe>",
			"<source src=\"open&#x814",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3320_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3320_3320;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><section><template shadowrootmode=\"open\" shadowrootdelegatesfocus shadowrootslotassignment=\"manual\"><slot name=\"s820\"></slot></template></section></aside>",
			"<em data-m1054=\"&#xD86C;&#xE278;&#xE298;&amp;&lt;&gt;&quot;&apos;\" data-n1054=\"\u{0337}\u{2849}\u{1f872}\"></em>",
			"<wbr/><label for=\"m\">v820</label><link rel=\"preload\" href=\"//c.example\"/><input type=\"date\"/><meta name=\"author\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"4\" rx=\"6\" ry=\"2\" stroke=\"tan\" fill=\"none\"/></g></svg>",
			"<script>const r1720=\"</script><noscript></noscript>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><b>raw1720</b></textarea><title>t820</title><iframe srcdoc=\"<i>s1720</i>\"></iframe>",
			"<track src=\"open&#x820",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3326_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3326_3326;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s826\"></slot></template></figure></footer>",
			"<strong data-m1060=\"&#xD86D;&#xE27E;&#xE29E;&amp;&lt;&gt;&quot;&apos;\" data-n1060=\"\u{0338}\u{284a}\u{1f873}\"></strong>",
			"<area shape=\"rect\" coords=\"1,1,6,6\"/><label for=\"n\">v826</label><link rel=\"manifest\" href=\"//d.example/app.webmanifest\"/><input type=\"week\"/><meta name=\"color-scheme\"/>",
			"<svg><g><line x1=\"0\" y1=\"3\" x2=\"9\" y2=\"7\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1726=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><u>raw1726</u></textarea><title>t826</title><iframe srcdoc=\"<s>s1726</s>\"></iframe>",
			"<area shape=\"open&#x826",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3332_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3332_3332;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s832\"></slot></template></header></article>",
			"<em data-m1066=\"&#xD873;&#xE284;&#xE2A4;&amp;&lt;&gt;&quot;&apos;\" data-n1066=\"\u{0339}\u{2850}\u{1f879}\"></em>",
			"<area shape=\"rect\" coords=\"2,2,8,8\"/><label for=\"p\">v832</label><link rel=\"manifest\" href=\"//e.example/app.webmanifest\"/><input type=\"month\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"1\" y=\"2\" width=\"9\" height=\"6\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1732=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><b>raw1732</b></textarea><title>t832</title><iframe srcdoc=\"<i>s1732</i>\"></iframe>",
			"<area shape=\"open&#x832",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3338_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3338_3338;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s838\"></slot></template></aside></section>",
			"<mark data-m1072=\"&#xD879;&#xE28A;&#xE2AA;&amp;&lt;&gt;&quot;&apos;\" data-n1072=\"\u{033a}\u{2856}\u{1f87f}\"></mark>",
			"<area shape=\"rect\" coords=\"3,3,9,9\"/><label for=\"q\">v838</label><link rel=\"manifest\" href=\"//f.example/app.webmanifest\"/><input type=\"time\"/><meta name=\"viewport\"/>",
			"<svg><g><circle cx=\"4\" cy=\"5\" r=\"6\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1738=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><u>raw1738</u></textarea><title>t838</title><iframe srcdoc=\"<em>s1738</em>\"></iframe>",
			"<area shape=\"open&#x838",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3344_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3344_3344;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s844\"></slot></template></nav></main>",
			"<small data-m1078=\"&#xD87F;&#xE290;&#xE2B0;&amp;&lt;&gt;&quot;&apos;\" data-n1078=\"\u{033b}\u{285c}\u{1f885}\"></small>",
			"<area shape=\"rect\" coords=\"4,4,10,10\"/><label for=\"r\">v844</label><link rel=\"manifest\" href=\"//g.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"3\" cy=\"4\" rx=\"5\" ry=\"2\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1744=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><i>raw1744</i></textarea><title>t844</title><iframe srcdoc=\"<b>s1744</b>\"></iframe>",
			"<area shape=\"open&#x844",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3350_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3350_3350;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s850\"></slot></template></figure></footer>",
			"<strong data-m1084=\"&#xD885;&#xE296;&#xE2B6;&amp;&lt;&gt;&quot;&apos;\" data-n1084=\"\u{033c}\u{2862}\u{1f88b}\"></strong>",
			"<area shape=\"rect\" coords=\"5,5,11,11\"/><label for=\"s\">v850</label><link rel=\"manifest\" href=\"//h.example/app.webmanifest\"/><input type=\"email\"/><meta name=\"robots\"/>",
			"<svg><g><polyline points=\"0,0 5,5 10,0\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1750=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><b>raw1750</b></textarea><title>t850</title><iframe srcdoc=\"<s>s1750</s>\"></iframe>",
			"<area shape=\"open&#x850",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3356_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3356_3356;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s856\"></slot></template></header></article>",
			"<em data-m1090=\"&#xD88B;&#xE29C;&#xE2BC;&amp;&lt;&gt;&quot;&apos;\" data-n1090=\"\u{033d}\u{2868}\u{1f891}\"></em>",
			"<area shape=\"rect\" coords=\"6,6,12,12\"/><label for=\"t\">v856</label><link rel=\"manifest\" href=\"//i.example/app.webmanifest\"/><input type=\"url\"/><meta name=\"author\"/>",
			"<svg><g><polygon points=\"1,1 9,2 5,8\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1756=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><u>raw1756</u></textarea><title>t856</title><iframe srcdoc=\"<i>s1756</i>\"></iframe>",
			"<area shape=\"open&#x856",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3362_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3362_3362;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s862\"></slot></template></aside></section>",
			"<mark data-m1096=\"&#xD891;&#xE2A2;&#xE2C2;&amp;&lt;&gt;&quot;&apos;\" data-n1096=\"\u{033e}\u{286e}\u{1f897}\"></mark>",
			"<area shape=\"rect\" coords=\"7,7,13,13\"/><label for=\"u\">v862</label><link rel=\"manifest\" href=\"//j.example/app.webmanifest\"/><input type=\"tel\"/><meta name=\"keywords\"/>",
			"<svg><g><path d=\"M0 0 L8 8 Z\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1762=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1762</i></textarea><title>t862</title><iframe srcdoc=\"<em>s1762</em>\"></iframe>",
			"<area shape=\"open&#x862",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3368_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3368_3368;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s868\"></slot></template></nav></main>",
			"<small data-m1102=\"&#xD897;&#xE2A8;&#xE2C8;&amp;&lt;&gt;&quot;&apos;\" data-n1102=\"\u{033f}\u{2874}\u{1f89d}\"></small>",
			"<area shape=\"rect\" coords=\"8,8,14,14\"/><label for=\"v\">v868</label><link rel=\"manifest\" href=\"//k.example/app.webmanifest\"/><input type=\"number\"/><meta name=\"generator\"/>",
			"<svg><g><text x=\"1\" y=\"9\" fill=\"currentcolor\">g868</text></g></svg>",
			"<script>const r1768=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><b>raw1768</b></textarea><title>t868</title><iframe srcdoc=\"<b>s1768</b>\"></iframe>",
			"<area shape=\"open&#x868",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3374_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3374_3374;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s874\"></slot></template></figure></footer>",
			"<strong data-m1108=\"&#xD89D;&#xE2AE;&#xE2CE;&amp;&lt;&gt;&quot;&apos;\" data-n1108=\"\u{0340}\u{287a}\u{1f8a3}\"></strong>",
			"<area shape=\"rect\" coords=\"9,9,15,15\"/><label for=\"w\">v874</label><link rel=\"manifest\" href=\"//l.example/app.webmanifest\"/><input type=\"range\"/><meta name=\"referrer\"/>",
			"<svg><g><line x1=\"2\" y1=\"4\" x2=\"10\" y2=\"8\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1774=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><u>raw1774</u></textarea><title>t874</title><iframe srcdoc=\"<s>s1774</s>\"></iframe>",
			"<area shape=\"open&#x874",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3380_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3380_3380;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s880\"></slot></template></header></article>",
			"<em data-m1114=\"&#xD8A3;&#xE2B4;&#xE2D4;&amp;&lt;&gt;&quot;&apos;\" data-n1114=\"\u{0341}\u{2880}\u{1f8a9}\"></em>",
			"<area shape=\"rect\" coords=\"10,10,16,16\"/><label for=\"x\">v880</label><link rel=\"manifest\" href=\"//m.example/app.webmanifest\"/><input type=\"search\"/><meta name=\"theme-color\"/>",
			"<svg><g><rect x=\"2\" y=\"3\" width=\"10\" height=\"7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1780=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><b>raw1780</b></textarea><title>t880</title><iframe srcdoc=\"<i>s1780</i>\"></iframe>",
			"<area shape=\"open&#x880",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3386_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3386_3386;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s886\"></slot></template></aside></section>",
			"<mark data-m1120=\"&#xD8A9;&#xE2BA;&#xE2DA;&amp;&lt;&gt;&quot;&apos;\" data-n1120=\"\u{0342}\u{2886}\u{1f8af}\"></mark>",
			"<area shape=\"rect\" coords=\"11,11,17,17\"/><label for=\"y\">v886</label><link rel=\"manifest\" href=\"//n.example/app.webmanifest\"/><input type=\"color\"/><meta name=\"application-name\"/>",
			"<svg><g><circle cx=\"6\" cy=\"6\" r=\"4\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1786=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><u>raw1786</u></textarea><title>t886</title><iframe srcdoc=\"<em>s1786</em>\"></iframe>",
			"<area shape=\"open&#x886",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3392_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3392_3392;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s892\"></slot></template></nav></main>",
			"<small data-m1126=\"&#xD8AF;&#xE2C0;&#xE2E0;&amp;&lt;&gt;&quot;&apos;\" data-n1126=\"\u{0343}\u{288c}\u{1f8b5}\"></small>",
			"<area shape=\"rect\" coords=\"12,12,18,18\"/><label for=\"z\">v892</label><link rel=\"manifest\" href=\"//o.example/app.webmanifest\"/><input type=\"password\"/><meta name=\"format-detection\"/>",
			"<svg><g><ellipse cx=\"5\" cy=\"5\" rx=\"6\" ry=\"3\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1792=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><i>raw1792</i></textarea><title>t892</title><iframe srcdoc=\"<b>s1792</b>\"></iframe>",
			"<area shape=\"open&#x892",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3398_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3398_3398;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s898\"></slot></template></figure></footer>",
			"<strong data-m1132=\"&#xD8B5;&#xE2C6;&#xE2E6;&amp;&lt;&gt;&quot;&apos;\" data-n1132=\"\u{0344}\u{2892}\u{1f8bb}\"></strong>",
			"<area shape=\"rect\" coords=\"13,13,19,19\"/><label for=\"a\">v898</label><link rel=\"manifest\" href=\"//p.example/app.webmanifest\"/><input type=\"checkbox\"/><meta name=\"apple-mobile-web-app-capable\"/>",
			"<svg><g><line x1=\"3\" y1=\"5\" x2=\"11\" y2=\"9\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1798=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><b>raw1798</b></textarea><title>t898</title><iframe srcdoc=\"<s>s1798</s>\"></iframe>",
			"<area shape=\"open&#x898",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3404_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3404_3404;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s904\"></slot></template></header></article>",
			"<em data-m1138=\"&#xD8BB;&#xE2CC;&#xE2EC;&amp;&lt;&gt;&quot;&apos;\" data-n1138=\"\u{0345}\u{2898}\u{1f8c1}\"></em>",
			"<area shape=\"rect\" coords=\"14,14,20,20\"/><label for=\"b\">v904</label><link rel=\"manifest\" href=\"//q.example/app.webmanifest\"/><input type=\"radio\"/><meta name=\"twitter:card\"/>",
			"<svg><g><rect x=\"3\" y=\"4\" width=\"11\" height=\"8\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1804=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><u>raw1804</u></textarea><title>t904</title><iframe srcdoc=\"<i>s1804</i>\"></iframe>",
			"<area shape=\"open&#x904",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3410_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3410_3410;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s910\"></slot></template></aside></section>",
			"<mark data-m1144=\"&#xD8C1;&#xE2D2;&#xE2F2;&amp;&lt;&gt;&quot;&apos;\" data-n1144=\"\u{0346}\u{289e}\u{1f8c7}\"></mark>",
			"<area shape=\"rect\" coords=\"15,15,21,21\"/><label for=\"c\">v910</label><link rel=\"manifest\" href=\"//r.example/app.webmanifest\"/><input type=\"hidden\"/><meta name=\"og:title\"/>",
			"<svg><g><polyline points=\"1,1 6,4 11,1\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1810=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1810</i></textarea><title>t910</title><iframe srcdoc=\"<em>s1810</em>\"></iframe>",
			"<area shape=\"open&#x910",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3416_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3416_3416;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s916\"></slot></template></figure></footer>",
			"<strong data-m1150=\"&#xD8C7;&#xE2D8;&#xE2F8;&amp;&lt;&gt;&quot;&apos;\" data-n1150=\"\u{0347}\u{28a4}\u{1f8cd}\"></strong>",
			"<area shape=\"rect\" coords=\"16,16,22,22\"/><label for=\"d\">v916</label><link rel=\"manifest\" href=\"//s.example/app.webmanifest\"/><input type=\"file\"/><meta name=\"og:url\"/>",
			"<svg><g><polygon points=\"0,0 8,0 4,7\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1816=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><b>raw1816</b></textarea><title>t916</title><iframe srcdoc=\"<s>s1816</s>\"></iframe>",
			"<area shape=\"open&#x916",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3422_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3422_3422;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s922\"></slot></template></nav></main>",
			"<small data-m1156=\"&#xD8CD;&#xE2DE;&#xE2FE;&amp;&lt;&gt;&quot;&apos;\" data-n1156=\"\u{0348}\u{28aa}\u{1f8d3}\"></small>",
			"<area shape=\"rect\" coords=\"17,17,23,23\"/><label for=\"e\">v922</label><link rel=\"manifest\" href=\"//t.example/app.webmanifest\"/><input type=\"submit\"/><meta name=\"og:type\"/>",
			"<svg><g><text x=\"2\" y=\"8\" fill=\"currentcolor\">g922</text></g></svg>",
			"<script>const r1822=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><b>raw1822</b></textarea><title>t922</title><iframe srcdoc=\"<b>s1822</b>\"></iframe>",
			"<area shape=\"open&#x922",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3428_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3428_3428;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s928\"></slot></template></aside></section>",
			"<mark data-m1162=\"&#xD8D3;&#xE2E4;&#xE304;&amp;&lt;&gt;&quot;&apos;\" data-n1162=\"\u{0349}\u{28b0}\u{1f8d9}\"></mark>",
			"<area shape=\"rect\" coords=\"18,18,24,24\"/><label for=\"f\">v928</label><link rel=\"manifest\" href=\"//u.example/app.webmanifest\"/><input type=\"reset\"/><meta name=\"og:image\"/>",
			"<svg><g><circle cx=\"7\" cy=\"7\" r=\"3\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1828=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1828</i></textarea><title>t928</title><iframe srcdoc=\"<em>s1828</em>\"></iframe>",
			"<area shape=\"open&#x928",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3434_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3434_3434;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s934\"></slot></template></figure></footer>",
			"<strong data-m1168=\"&#xD8D9;&#xE2EA;&#xE30A;&amp;&lt;&gt;&quot;&apos;\" data-n1168=\"\u{034a}\u{28b6}\u{1f8df}\"></strong>",
			"<area shape=\"rect\" coords=\"19,19,25,25\"/><label for=\"g\">v934</label><link rel=\"manifest\" href=\"//v.example/app.webmanifest\"/><input type=\"button\"/><meta name=\"og:site_name\"/>",
			"<svg><g><rect x=\"4\" y=\"5\" width=\"12\" height=\"9\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1834=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><b>raw1834</b></textarea><title>t934</title><iframe srcdoc=\"<s>s1834</s>\"></iframe>",
			"<area shape=\"open&#x934",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3440_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3440_3440;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s940\"></slot></template></header></article>",
			"<em data-m1174=\"&#xD8DF;&#xE2F0;&#xE310;&amp;&lt;&gt;&quot;&apos;\" data-n1174=\"\u{034b}\u{28bc}\u{1f8e5}\"></em>",
			"<area shape=\"rect\" coords=\"20,20,26,26\"/><label for=\"h\">v940</label><link rel=\"manifest\" href=\"//w.example/app.webmanifest\"/><input type=\"month\"/><meta name=\"og:locale\"/>",
			"<svg><g><line x1=\"4\" y1=\"6\" x2=\"12\" y2=\"10\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1840=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><u>raw1840</u></textarea><title>t940</title><iframe srcdoc=\"<i>s1840</i>\"></iframe>",
			"<area shape=\"open&#x940",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3446_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3446_3446;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s946\"></slot></template></nav></main>",
			"<small data-m1180=\"&#xD8E5;&#xE2F6;&#xE316;&amp;&lt;&gt;&quot;&apos;\" data-n1180=\"\u{034c}\u{28c2}\u{1f8eb}\"></small>",
			"<area shape=\"rect\" coords=\"21,21,27,27\"/><label for=\"i\">v946</label><link rel=\"manifest\" href=\"//x.example/app.webmanifest\"/><input type=\"week\"/><meta name=\"og:description\"/>",
			"<svg><g><ellipse cx=\"6\" cy=\"6\" rx=\"5\" ry=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1846=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><b>raw1846</b></textarea><title>t946</title><iframe srcdoc=\"<b>s1846</b>\"></iframe>",
			"<area shape=\"open&#x946",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3452_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3452_3452;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s952\"></slot></template></aside></section>",
			"<mark data-m1186=\"&#xD8EB;&#xE2FC;&#xE31C;&amp;&lt;&gt;&quot;&apos;\" data-n1186=\"\u{034d}\u{28c8}\u{1f8f1}\"></mark>",
			"<area shape=\"rect\" coords=\"22,22,28,28\"/><label for=\"j\">v952</label><link rel=\"manifest\" href=\"//y.example/app.webmanifest\"/><input type=\"time\"/><meta name=\"twitter:title\"/>",
			"<svg><g><circle cx=\"8\" cy=\"8\" r=\"2\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1852=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1852</i></textarea><title>t952</title><iframe srcdoc=\"<em>s1852</em>\"></iframe>",
			"<area shape=\"open&#x952",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3458_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3458_3458;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s958\"></slot></template></header></article>",
			"<em data-m1192=\"&#xD8F1;&#xE302;&#xE322;&amp;&lt;&gt;&quot;&apos;\" data-n1192=\"\u{034e}\u{28ce}\u{1f8f7}\"></em>",
			"<area shape=\"rect\" coords=\"23,23,29,29\"/><label for=\"k\">v958</label><link rel=\"manifest\" href=\"//z.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"twitter:image\"/>",
			"<svg><g><polyline points=\"2,2 7,5 12,2\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1858=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><b>raw1858</b></textarea><title>t958</title><iframe srcdoc=\"<i>s1858</i>\"></iframe>",
			"<area shape=\"open&#x958",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3464_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3464_3464;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><figure><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s964\"></slot></template></figure></footer>",
			"<strong data-m1198=\"&#xD8F7;&#xE308;&#xE328;&amp;&lt;&gt;&quot;&apos;\" data-n1198=\"\u{034f}\u{28d4}\u{1f8fd}\"></strong>",
			"<area shape=\"rect\" coords=\"24,24,30,30\"/><label for=\"l\">v964</label><link rel=\"manifest\" href=\"//a.example/app.webmanifest\"/><input type=\"email\"/><meta name=\"description\"/>",
			"<svg><g><rect x=\"5\" y=\"6\" width=\"13\" height=\"10\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1864=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><b>raw1864</b></textarea><title>t964</title><iframe srcdoc=\"<s>s1864</s>\"></iframe>",
			"<area shape=\"open&#x964",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3470_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3470_3470;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><aside><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s970\"></slot></template></aside></section>",
			"<mark data-m1204=\"&#xD8FD;&#xE30E;&#xE32E;&amp;&lt;&gt;&quot;&apos;\" data-n1204=\"\u{0350}\u{28da}\u{1f903}\"></mark>",
			"<area shape=\"rect\" coords=\"25,25,31,31\"/><label for=\"m\">v970</label><link rel=\"manifest\" href=\"//b.example/app.webmanifest\"/><input type=\"url\"/><meta name=\"robots\"/>",
			"<svg><g><polygon points=\"1,1 7,1 4,6\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1870=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><i>raw1870</i></textarea><title>t970</title><iframe srcdoc=\"<em>s1870</em>\"></iframe>",
			"<area shape=\"open&#x970",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3476_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3476_3476;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><nav><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s976\"></slot></template></nav></main>",
			"<small data-m1210=\"&#xD903;&#xE314;&#xE334;&amp;&lt;&gt;&quot;&apos;\" data-n1210=\"\u{0351}\u{28e0}\u{1f909}\"></small>",
			"<area shape=\"rect\" coords=\"26,26,32,32\"/><label for=\"n\">v976</label><link rel=\"manifest\" href=\"//c.example/app.webmanifest\"/><input type=\"tel\"/><meta name=\"theme-color\"/>",
			"<svg><g><path d=\"M1 1 L9 9 Z\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1876=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><b>raw1876</b></textarea><title>t976</title><iframe srcdoc=\"<b>s1876</b>\"></iframe>",
			"<area shape=\"open&#x976",
			"</nav",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3482_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3482_3482;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s982\"></slot></template></header></article>",
			"<em data-m1216=\"&#xD909;&#xE31A;&#xE33A;&amp;&lt;&gt;&quot;&apos;\" data-n1216=\"\u{0352}\u{28e6}\u{1f90f}\"></em>",
			"<area shape=\"rect\" coords=\"27,27,33,33\"/><label for=\"o\">v982</label><link rel=\"manifest\" href=\"//d.example/app.webmanifest\"/><input type=\"number\"/><meta name=\"viewport\"/>",
			"<svg><g><ellipse cx=\"7\" cy=\"5\" rx=\"4\" ry=\"3\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1882=\"</script><style></style>\";</script><style>dt{content:\"</style>\"}</style>",
			"<textarea><u>raw1882</u></textarea><title>t982</title><iframe srcdoc=\"<i>s1882</i>\"></iframe>",
			"<area shape=\"open&#x982",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3488_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3488_3488;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s988\"></slot></template></header></article>",
			"<em data-m1222=\"&#xD90F;&#xE320;&#xE340;&amp;&lt;&gt;&quot;&apos;\" data-n1222=\"\u{0358}\u{28ec}\u{1f915}\"></em>",
			"<area shape=\"rect\" coords=\"28,28,34,34\"/><label for=\"p\">v988</label><link rel=\"manifest\" href=\"//e.example/app.webmanifest\"/><input type=\"range\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"8\" cy=\"6\" rx=\"5\" ry=\"4\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1888=\"</script><style></style>\";</script><style>dd{content:\"</style>\"}</style>",
			"<textarea><u>raw1888</u></textarea><title>t988</title><iframe srcdoc=\"<i>s1888</i>\"></iframe>",
			"<area shape=\"open&#x988",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3494_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3494_3494;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s994\"></slot></template></header></article>",
			"<em data-m1228=\"&#xD915;&#xE326;&#xE346;&amp;&lt;&gt;&quot;&apos;\" data-n1228=\"\u{035e}\u{28f2}\u{1f91b}\"></em>",
			"<area shape=\"rect\" coords=\"29,29,35,35\"/><label for=\"q\">v994</label><link rel=\"manifest\" href=\"//f.example/app.webmanifest\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"9\" cy=\"7\" rx=\"6\" ry=\"5\" stroke=\"maroon\" fill=\"none\"/></g></svg>",
			"<script>const r1894=\"</script><style></style>\";</script><style>li{content:\"</style>\"}</style>",
			"<textarea><u>raw1894</u></textarea><title>t994</title><iframe srcdoc=\"<i>s1894</i>\"></iframe>",
			"<area shape=\"open&#x994",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3500_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3500_3500;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1000\"></slot></template></header></article>",
			"<em data-m1234=\"&#xD91B;&#xE32C;&#xE34C;&amp;&lt;&gt;&quot;&apos;\" data-n1234=\"\u{0364}\u{28f8}\u{1f921}\"></em>",
			"<area shape=\"rect\" coords=\"30,30,36,36\"/><label for=\"r\">v1000</label><link rel=\"manifest\" href=\"//g.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"10\" cy=\"8\" rx=\"7\" ry=\"6\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1900=\"</script><style></style>\";</script><style>ul{content:\"</style>\"}</style>",
			"<textarea><u>raw1900</u></textarea><title>t1000</title><iframe srcdoc=\"<i>s1900</i>\"></iframe>",
			"<area shape=\"open&#x1000",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3506_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3506_3506;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1006\"></slot></template></header></article>",
			"<em data-m1240=\"&#xD921;&#xE332;&#xE352;&amp;&lt;&gt;&quot;&apos;\" data-n1240=\"\u{036a}\u{28fe}\u{1f927}\"></em>",
			"<area shape=\"rect\" coords=\"31,31,37,37\"/><label for=\"s\">v1006</label><link rel=\"manifest\" href=\"//h.example/app.webmanifest\"/><input type=\"time\"/><meta name=\"author\"/>",
			"<svg><g><ellipse cx=\"11\" cy=\"9\" rx=\"8\" ry=\"7\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r1906=\"</script><style></style>\";</script><style>ol{content:\"</style>\"}</style>",
			"<textarea><u>raw1906</u></textarea><title>t1006</title><iframe srcdoc=\"<i>s1906</i>\"></iframe>",
			"<area shape=\"open&#x1006",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3512_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3512_3512;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1012\"></slot></template></header></article>",
			"<em data-m1246=\"&#xD927;&#xE338;&#xE358;&amp;&lt;&gt;&quot;&apos;\" data-n1246=\"\u{0370}\u{2904}\u{1f92d}\"></em>",
			"<area shape=\"rect\" coords=\"32,32,38,38\"/><label for=\"t\">v1012</label><link rel=\"manifest\" href=\"//i.example/app.webmanifest\"/><input type=\"week\"/><meta name=\"keywords\"/>",
			"<svg><g><ellipse cx=\"12\" cy=\"10\" rx=\"9\" ry=\"8\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r1912=\"</script><style></style>\";</script><style>dl{content:\"</style>\"}</style>",
			"<textarea><u>raw1912</u></textarea><title>t1012</title><iframe srcdoc=\"<i>s1912</i>\"></iframe>",
			"<area shape=\"open&#x1012",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3518_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3518_3518;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1018\"></slot></template></header></article>",
			"<em data-m1252=\"&#xD92D;&#xE33E;&#xE35E;&amp;&lt;&gt;&quot;&apos;\" data-n1252=\"\u{0376}\u{290a}\u{1f933}\"></em>",
			"<area shape=\"rect\" coords=\"33,33,39,39\"/><label for=\"u\">v1018</label><link rel=\"manifest\" href=\"//j.example/app.webmanifest\"/><input type=\"month\"/><meta name=\"generator\"/>",
			"<svg><g><ellipse cx=\"13\" cy=\"11\" rx=\"10\" ry=\"9\" stroke=\"khaki\" fill=\"none\"/></g></svg>",
			"<script>const r1918=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw1918</u></textarea><title>t1018</title><iframe srcdoc=\"<i>s1918</i>\"></iframe>",
			"<area shape=\"open&#x1018",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3524_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3524_3524;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1024\"></slot></template></header></article>",
			"<em data-m1258=\"&#xD933;&#xE344;&#xE364;&amp;&lt;&gt;&quot;&apos;\" data-n1258=\"\u{037c}\u{2910}\u{1f939}\"></em>",
			"<area shape=\"rect\" coords=\"34,34,40,40\"/><label for=\"v\">v1024</label><link rel=\"manifest\" href=\"//k.example/app.webmanifest\"/><input type=\"email\"/><meta name=\"twitter:card\"/>",
			"<svg><g><ellipse cx=\"14\" cy=\"12\" rx=\"11\" ry=\"10\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1924=\"</script><style></style>\";</script><style>aside{content:\"</style>\"}</style>",
			"<textarea><u>raw1924</u></textarea><title>t1024</title><iframe srcdoc=\"<i>s1924</i>\"></iframe>",
			"<area shape=\"open&#x1024",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3530_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3530_3530;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1030\"></slot></template></header></article>",
			"<em data-m1264=\"&#xD939;&#xE34A;&#xE36A;&amp;&lt;&gt;&quot;&apos;\" data-n1264=\"\u{0382}\u{2916}\u{1f93f}\"></em>",
			"<area shape=\"rect\" coords=\"35,35,41,41\"/><label for=\"w\">v1030</label><link rel=\"manifest\" href=\"//l.example/app.webmanifest\"/><input type=\"url\"/><meta name=\"og:title\"/>",
			"<svg><g><ellipse cx=\"15\" cy=\"13\" rx=\"12\" ry=\"11\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r1930=\"</script><style></style>\";</script><style>main{content:\"</style>\"}</style>",
			"<textarea><u>raw1930</u></textarea><title>t1030</title><iframe srcdoc=\"<i>s1930</i>\"></iframe>",
			"<area shape=\"open&#x1030",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3536_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3536_3536;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1036\"></slot></template></header></article>",
			"<em data-m1270=\"&#xD93F;&#xE350;&#xE370;&amp;&lt;&gt;&quot;&apos;\" data-n1270=\"\u{0388}\u{291c}\u{1f945}\"></em>",
			"<area shape=\"rect\" coords=\"36,36,42,42\"/><label for=\"x\">v1036</label><link rel=\"manifest\" href=\"//m.example/app.webmanifest\"/><input type=\"tel\"/><meta name=\"og:type\"/>",
			"<svg><g><ellipse cx=\"16\" cy=\"14\" rx=\"13\" ry=\"12\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1936=\"</script><style></style>\";</script><style>section{content:\"</style>\"}</style>",
			"<textarea><u>raw1936</u></textarea><title>t1036</title><iframe srcdoc=\"<i>s1936</i>\"></iframe>",
			"<area shape=\"open&#x1036",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3542_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3542_3542;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1042\"></slot></template></header></article>",
			"<em data-m1276=\"&#xD945;&#xE356;&#xE376;&amp;&lt;&gt;&quot;&apos;\" data-n1276=\"\u{038e}\u{2922}\u{1f94b}\"></em>",
			"<area shape=\"rect\" coords=\"37,37,43,43\"/><label for=\"y\">v1042</label><link rel=\"manifest\" href=\"//n.example/app.webmanifest\"/><input type=\"search\"/><meta name=\"og:url\"/>",
			"<svg><g><ellipse cx=\"17\" cy=\"15\" rx=\"14\" ry=\"13\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1942=\"</script><style></style>\";</script><style>footer{content:\"</style>\"}</style>",
			"<textarea><u>raw1942</u></textarea><title>t1042</title><iframe srcdoc=\"<i>s1942</i>\"></iframe>",
			"<area shape=\"open&#x1042",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3548_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3548_3548;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1048\"></slot></template></header></article>",
			"<em data-m1282=\"&#xD94B;&#xE35C;&#xE37C;&amp;&lt;&gt;&quot;&apos;\" data-n1282=\"\u{0394}\u{2928}\u{1f951}\"></em>",
			"<area shape=\"rect\" coords=\"38,38,44,44\"/><label for=\"z\">v1048</label><link rel=\"manifest\" href=\"//o.example/app.webmanifest\"/><input type=\"checkbox\"/><meta name=\"format-detection\"/>",
			"<svg><g><ellipse cx=\"18\" cy=\"16\" rx=\"15\" ry=\"14\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r1948=\"</script><style></style>\";</script><style>header{content:\"</style>\"}</style>",
			"<textarea><u>raw1948</u></textarea><title>t1048</title><iframe srcdoc=\"<i>s1948</i>\"></iframe>",
			"<area shape=\"open&#x1048",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3554_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3554_3554;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1054\"></slot></template></header></article>",
			"<em data-m1288=\"&#xD951;&#xE362;&#xE382;&amp;&lt;&gt;&quot;&apos;\" data-n1288=\"\u{039a}\u{292e}\u{1f957}\"></em>",
			"<area shape=\"rect\" coords=\"39,39,45,45\"/><label for=\"a\">v1054</label><link rel=\"manifest\" href=\"//p.example/app.webmanifest\"/><input type=\"radio\"/><meta name=\"referrer\"/>",
			"<svg><g><ellipse cx=\"19\" cy=\"17\" rx=\"16\" ry=\"15\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r1954=\"</script><style></style>\";</script><style>figure{content:\"</style>\"}</style>",
			"<textarea><u>raw1954</u></textarea><title>t1054</title><iframe srcdoc=\"<i>s1954</i>\"></iframe>",
			"<area shape=\"open&#x1054",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3560_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3560_3560;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1060\"></slot></template></header></article>",
			"<em data-m1294=\"&#xD957;&#xE368;&#xE388;&amp;&lt;&gt;&quot;&apos;\" data-n1294=\"\u{03a0}\u{2934}\u{1f95d}\"></em>",
			"<area shape=\"rect\" coords=\"40,40,46,46\"/><label for=\"b\">v1060</label><link rel=\"manifest\" href=\"//q.example/app.webmanifest\"/><input type=\"file\"/><meta name=\"apple-mobile-web-app-capable\"/>",
			"<svg><g><ellipse cx=\"20\" cy=\"18\" rx=\"17\" ry=\"16\" stroke=\"olive\" fill=\"none\"/></g></svg>",
			"<script>const r1960=\"</script><style></style>\";</script><style>caption{content:\"</style>\"}</style>",
			"<textarea><u>raw1960</u></textarea><title>t1060</title><iframe srcdoc=\"<i>s1960</i>\"></iframe>",
			"<area shape=\"open&#x1060",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3566_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3566_3566;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1066\"></slot></template></header></article>",
			"<em data-m1300=\"&#xD95D;&#xE36E;&#xE38E;&amp;&lt;&gt;&quot;&apos;\" data-n1300=\"\u{03a6}\u{293a}\u{1f963}\"></em>",
			"<area shape=\"rect\" coords=\"41,41,47,47\"/><label for=\"c\">v1066</label><link rel=\"manifest\" href=\"//r.example/app.webmanifest\"/><input type=\"range\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"21\" cy=\"19\" rx=\"18\" ry=\"17\" stroke=\"aqua\" fill=\"none\"/></g></svg>",
			"<script>const r1966=\"</script><style></style>\";</script><style>tbody{content:\"</style>\"}</style>",
			"<textarea><u>raw1966</u></textarea><title>t1066</title><iframe srcdoc=\"<i>s1966</i>\"></iframe>",
			"<area shape=\"open&#x1066",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3572_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3572_3572;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1072\"></slot></template></header></article>",
			"<em data-m1306=\"&#xD963;&#xE374;&#xE394;&amp;&lt;&gt;&quot;&apos;\" data-n1306=\"\u{03ac}\u{2940}\u{1f969}\"></em>",
			"<area shape=\"rect\" coords=\"42,42,48,48\"/><label for=\"d\">v1072</label><link rel=\"manifest\" href=\"//s.example/app.webmanifest\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"22\" cy=\"20\" rx=\"19\" ry=\"18\" stroke=\"blue\" fill=\"none\"/></g></svg>",
			"<script>const r1972=\"</script><style></style>\";</script><style>thead{content:\"</style>\"}</style>",
			"<textarea><u>raw1972</u></textarea><title>t1072</title><iframe srcdoc=\"<i>s1972</i>\"></iframe>",
			"<area shape=\"open&#x1072",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3578_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3578_3578;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1078\"></slot></template></header></article>",
			"<em data-m1312=\"&#xD969;&#xE37A;&#xE39A;&amp;&lt;&gt;&quot;&apos;\" data-n1312=\"\u{03b2}\u{2946}\u{1f96f}\"></em>",
			"<area shape=\"rect\" coords=\"43,43,49,49\"/><label for=\"e\">v1078</label><link rel=\"manifest\" href=\"//t.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"23\" cy=\"21\" rx=\"20\" ry=\"19\" stroke=\"red\" fill=\"none\"/></g></svg>",
			"<script>const r1978=\"</script><style></style>\";</script><style>tfoot{content:\"</style>\"}</style>",
			"<textarea><u>raw1978</u></textarea><title>t1078</title><iframe srcdoc=\"<i>s1978</i>\"></iframe>",
			"<area shape=\"open&#x1078",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3584_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3584_3584;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1084\"></slot></template></header></article>",
			"<em data-m1318=\"&#xD96F;&#xE380;&#xE3A0;&amp;&lt;&gt;&quot;&apos;\" data-n1318=\"\u{03b8}\u{294c}\u{1f975}\"></em>",
			"<area shape=\"rect\" coords=\"44,44,50,50\"/><label for=\"f\">v1084</label><link rel=\"manifest\" href=\"//u.example/app.webmanifest\"/><input type=\"time\"/><meta name=\"author\"/>",
			"<svg><g><ellipse cx=\"24\" cy=\"22\" rx=\"21\" ry=\"20\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r1984=\"</script><style></style>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><u>raw1984</u></textarea><title>t1084</title><iframe srcdoc=\"<i>s1984</i>\"></iframe>",
			"<area shape=\"open&#x1084",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3590_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3590_3590;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1090\"></slot></template></header></article>",
			"<em data-m1324=\"&#xD975;&#xE386;&#xE3A6;&amp;&lt;&gt;&quot;&apos;\" data-n1324=\"\u{03be}\u{2952}\u{1f97b}\"></em>",
			"<area shape=\"rect\" coords=\"45,45,51,51\"/><label for=\"g\">v1090</label><link rel=\"manifest\" href=\"//v.example/app.webmanifest\"/><input type=\"week\"/><meta name=\"keywords\"/>",
			"<svg><g><ellipse cx=\"25\" cy=\"23\" rx=\"22\" ry=\"21\" stroke=\"lime\" fill=\"none\"/></g></svg>",
			"<script>const r1990=\"</script><style></style>\";</script><style>tr{content:\"</style>\"}</style>",
			"<textarea><u>raw1990</u></textarea><title>t1090</title><iframe srcdoc=\"<i>s1990</i>\"></iframe>",
			"<area shape=\"open&#x1090",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3596_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3596_3596;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1096\"></slot></template></header></article>",
			"<em data-m1330=\"&#xD97B;&#xE38C;&#xE3AC;&amp;&lt;&gt;&quot;&apos;\" data-n1330=\"\u{03c4}\u{2958}\u{1f981}\"></em>",
			"<area shape=\"rect\" coords=\"46,46,52,52\"/><label for=\"h\">v1096</label><link rel=\"manifest\" href=\"//w.example/app.webmanifest\"/><input type=\"month\"/><meta name=\"generator\"/>",
			"<svg><g><ellipse cx=\"26\" cy=\"24\" rx=\"23\" ry=\"22\" stroke=\"plum\" fill=\"none\"/></g></svg>",
			"<script>const r1996=\"</script><style></style>\";</script><style>th{content:\"</style>\"}</style>",
			"<textarea><u>raw1996</u></textarea><title>t1096</title><iframe srcdoc=\"<i>s1996</i>\"></iframe>",
			"<area shape=\"open&#x1096",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3602_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3602_3602;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1102\"></slot></template></header></article>",
			"<em data-m1336=\"&#xD981;&#xE392;&#xE3B2;&amp;&lt;&gt;&quot;&apos;\" data-n1336=\"\u{03ca}\u{295e}\u{1f987}\"></em>",
			"<area shape=\"rect\" coords=\"47,47,53,53\"/><label for=\"i\">v1102</label><link rel=\"manifest\" href=\"//x.example/app.webmanifest\"/><input type=\"email\"/><meta name=\"twitter:card\"/>",
			"<svg><g><ellipse cx=\"27\" cy=\"25\" rx=\"24\" ry=\"23\" stroke=\"navy\" fill=\"none\"/></g></svg>",
			"<script>const r2002=\"</script><style></style>\";</script><style>td{content:\"</style>\"}</style>",
			"<textarea><u>raw2002</u></textarea><title>t1102</title><iframe srcdoc=\"<i>s2002</i>\"></iframe>",
			"<area shape=\"open&#x1102",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3608_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3608_3608;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1108\"></slot></template></header></article>",
			"<em data-m1342=\"&#xD987;&#xE398;&#xE3B8;&amp;&lt;&gt;&quot;&apos;\" data-n1342=\"\u{03d0}\u{2964}\u{1f98d}\"></em>",
			"<area shape=\"rect\" coords=\"48,48,54,54\"/><label for=\"j\">v1108</label><link rel=\"manifest\" href=\"//y.example/app.webmanifest\"/><input type=\"tel\"/><meta name=\"og:title\"/>",
			"<svg><g><ellipse cx=\"28\" cy=\"26\" rx=\"25\" ry=\"24\" stroke=\"cyan\" fill=\"none\"/></g></svg>",
			"<script>const r2008=\"</script><style></style>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><u>raw2008</u></textarea><title>t1108</title><iframe srcdoc=\"<i>s2008</i>\"></iframe>",
			"<area shape=\"open&#x1108",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3614_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3614_3614;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1114\"></slot></template></header></article>",
			"<em data-m1348=\"&#xD98D;&#xE39E;&#xE3BE;&amp;&lt;&gt;&quot;&apos;\" data-n1348=\"\u{03d6}\u{296a}\u{1f993}\"></em>",
			"<area shape=\"rect\" coords=\"49,49,55,55\"/><label for=\"k\">v1114</label><link rel=\"manifest\" href=\"//z.example/app.webmanifest\"/><input type=\"search\"/><meta name=\"og:url\"/>",
			"<svg><g><ellipse cx=\"29\" cy=\"27\" rx=\"26\" ry=\"25\" stroke=\"gray\" fill=\"none\"/></g></svg>",
			"<script>const r2014=\"</script><style></style>\";</script><style>row{content:\"</style>\"}</style>",
			"<textarea><u>raw2014</u></textarea><title>t1114</title><iframe srcdoc=\"<i>s2014</i>\"></iframe>",
			"<area shape=\"open&#x1114",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3620_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3620_3620;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1120\"></slot></template></header></article>",
			"<em data-m1354=\"&#xD993;&#xE3A4;&#xE3C4;&amp;&lt;&gt;&quot;&apos;\" data-n1354=\"\u{03dc}\u{2970}\u{1f999}\"></em>",
			"<area shape=\"rect\" coords=\"50,50,56,56\"/><label for=\"l\">v1120</label><link rel=\"manifest\" href=\"//a2.example/app.webmanifest\"/><input type=\"checkbox\"/><meta name=\"format-detection\"/>",
			"<svg><g><ellipse cx=\"30\" cy=\"28\" rx=\"27\" ry=\"26\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2020=\"</script><style></style>\";</script><style>gap{content:\"</style>\"}</style>",
			"<textarea><u>raw2020</u></textarea><title>t1120</title><iframe srcdoc=\"<i>s2020</i>\"></iframe>",
			"<area shape=\"open&#x1120",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3626_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3626_3626;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1126\"></slot></template></header></article>",
			"<em data-m1360=\"&#xD999;&#xE3AA;&#xE3CA;&amp;&lt;&gt;&quot;&apos;\" data-n1360=\"\u{03e2}\u{2976}\u{1f99f}\"></em>",
			"<area shape=\"rect\" coords=\"51,51,57,57\"/><label for=\"m\">v1126</label><link rel=\"manifest\" href=\"//b2.example/app.webmanifest\"/><input type=\"radio\"/><meta name=\"referrer\"/>",
			"<svg><g><ellipse cx=\"31\" cy=\"29\" rx=\"28\" ry=\"27\" stroke=\"coral\" fill=\"none\"/></g></svg>",
			"<script>const r2026=\"</script><style></style>\";</script><style>flex{content:\"</style>\"}</style>",
			"<textarea><u>raw2026</u></textarea><title>t1126</title><iframe srcdoc=\"<i>s2026</i>\"></iframe>",
			"<area shape=\"open&#x1126",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3632_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3632_3632;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1132\"></slot></template></header></article>",
			"<em data-m1366=\"&#xD99F;&#xE3B0;&#xE3D0;&amp;&lt;&gt;&quot;&apos;\" data-n1366=\"\u{03e8}\u{297c}\u{1f9a5}\"></em>",
			"<area shape=\"rect\" coords=\"52,52,58,58\"/><label for=\"n\">v1132</label><link rel=\"manifest\" href=\"//c2.example/app.webmanifest\"/><input type=\"file\"/><meta name=\"apple-mobile-web-app-capable\"/>",
			"<svg><g><ellipse cx=\"32\" cy=\"30\" rx=\"29\" ry=\"28\" stroke=\"khaki\" fill=\"none\"/></g></svg>",
			"<script>const r2032=\"</script><style></style>\";</script><style>grid{content:\"</style>\"}</style>",
			"<textarea><u>raw2032</u></textarea><title>t1132</title><iframe srcdoc=\"<i>s2032</i>\"></iframe>",
			"<area shape=\"open&#x1132",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3638_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3638_3638;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1138\"></slot></template></header></article>",
			"<em data-m1372=\"&#xD9A5;&#xE3B6;&#xE3D6;&amp;&lt;&gt;&quot;&apos;\" data-n1372=\"\u{03ee}\u{2982}\u{1f9ab}\"></em>",
			"<area shape=\"rect\" coords=\"53,53,59,59\"/><label for=\"o\">v1138</label><link rel=\"manifest\" href=\"//d2.example/app.webmanifest\"/><input type=\"range\"/><meta name=\"theme-color\"/>",
			"<svg><g><ellipse cx=\"33\" cy=\"31\" rx=\"30\" ry=\"29\" stroke=\"peru\" fill=\"none\"/></g></svg>",
			"<script>const r2038=\"</script><style></style>\";</script><style>flex{content:\"</style>\"}</style>",
			"<textarea><u>raw2038</u></textarea><title>t1138</title><iframe srcdoc=\"<i>s2038</i>\"></iframe>",
			"<area shape=\"open&#x1138",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3644_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3644_3644;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1144\"></slot></template></header></article>",
			"<em data-m1378=\"&#xD9AB;&#xE3BC;&#xE3DC;&amp;&lt;&gt;&quot;&apos;\" data-n1378=\"\u{03f4}\u{2988}\u{1f9b1}\"></em>",
			"<area shape=\"rect\" coords=\"54,54,60,60\"/><label for=\"p\">v1144</label><link rel=\"manifest\" href=\"//e2.example/app.webmanifest\"/><input type=\"color\"/><meta name=\"description\"/>",
			"<svg><g><ellipse cx=\"34\" cy=\"32\" rx=\"31\" ry=\"30\" stroke=\"gold\" fill=\"none\"/></g></svg>",
			"<script>const r2044=\"</script><style></style>\";</script><style>col{content:\"</style>\"}</style>",
			"<textarea><u>raw2044</u></textarea><title>t1144</title><iframe srcdoc=\"<i>s2044</i>\"></iframe>",
			"<area shape=\"open&#x1144",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3650_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3650_3650;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1150\"></slot></template></header></article>",
			"<em data-m1384=\"&#xD9B1;&#xE3C2;&#xE3E2;&amp;&lt;&gt;&quot;&apos;\" data-n1384=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"55,55,61,61\"/><label for=\"q\">v1150</label><link rel=\"manifest\" href=\"//f2.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"35\" cy=\"33\" rx=\"32\" ry=\"31\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2050=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2050</u></textarea><title>t1150</title><iframe srcdoc=\"<i>s2050</i>\"></iframe>",
			"<area shape=\"open&#x1150",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3656_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3656_3656;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1156\"></slot></template></header></article>",
			"<em data-m1390=\"&#xD9B7;&#xE3C8;&#xE3E8;&amp;&lt;&gt;&quot;&apos;\" data-n1390=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"57,57,63,63\"/><label for=\"q\">v1156</label><link rel=\"manifest\" href=\"//f3.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"37\" cy=\"35\" rx=\"34\" ry=\"33\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2056=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2056</u></textarea><title>t1156</title><iframe srcdoc=\"<i>s2056</i>\"></iframe>",
			"<area shape=\"open&#x1156",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3662_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3662_3662;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1162\"></slot></template></header></article>",
			"<em data-m1396=\"&#xD9BD;&#xE3CE;&#xE3EE;&amp;&lt;&gt;&quot;&apos;\" data-n1396=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"59,59,65,65\"/><label for=\"q\">v1162</label><link rel=\"manifest\" href=\"//f4.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"39\" cy=\"37\" rx=\"36\" ry=\"35\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2062=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2062</u></textarea><title>t1162</title><iframe srcdoc=\"<i>s2062</i>\"></iframe>",
			"<area shape=\"open&#x1162",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3668_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3668_3668;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1168\"></slot></template></header></article>",
			"<em data-m1402=\"&#xD9C3;&#xE3D4;&#xE3F4;&amp;&lt;&gt;&quot;&apos;\" data-n1402=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"61,61,67,67\"/><label for=\"q\">v1168</label><link rel=\"manifest\" href=\"//f5.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"41\" cy=\"39\" rx=\"38\" ry=\"37\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2068=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2068</u></textarea><title>t1168</title><iframe srcdoc=\"<i>s2068</i>\"></iframe>",
			"<area shape=\"open&#x1168",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3674_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3674_3674;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1174\"></slot></template></header></article>",
			"<em data-m1408=\"&#xD9C9;&#xE3DA;&#xE3FA;&amp;&lt;&gt;&quot;&apos;\" data-n1408=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"63,63,69,69\"/><label for=\"q\">v1174</label><link rel=\"manifest\" href=\"//f6.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"43\" cy=\"41\" rx=\"40\" ry=\"39\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2074=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2074</u></textarea><title>t1174</title><iframe srcdoc=\"<i>s2074</i>\"></iframe>",
			"<area shape=\"open&#x1174",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3680_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3680_3680;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1180\"></slot></template></header></article>",
			"<em data-m1414=\"&#xD9CF;&#xE3E0;&#xE3FF;&amp;&lt;&gt;&quot;&apos;\" data-n1414=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"65,65,71,71\"/><label for=\"q\">v1180</label><link rel=\"manifest\" href=\"//f7.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"45\" cy=\"43\" rx=\"42\" ry=\"41\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2080=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2080</u></textarea><title>t1180</title><iframe srcdoc=\"<i>s2080</i>\"></iframe>",
			"<area shape=\"open&#x1180",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3686_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3686_3686;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1186\"></slot></template></header></article>",
			"<em data-m1420=\"&#xD9D5;&#xE3E6;&#xE405;&amp;&lt;&gt;&quot;&apos;\" data-n1420=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"67,67,73,73\"/><label for=\"q\">v1186</label><link rel=\"manifest\" href=\"//f8.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"47\" cy=\"45\" rx=\"44\" ry=\"43\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2086=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2086</u></textarea><title>t1186</title><iframe srcdoc=\"<i>s2086</i>\"></iframe>",
			"<area shape=\"open&#x1186",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3692_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3692_3692;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1192\"></slot></template></header></article>",
			"<em data-m1426=\"&#xD9DB;&#xE3EC;&#xE40B;&amp;&lt;&gt;&quot;&apos;\" data-n1426=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"69,69,75,75\"/><label for=\"q\">v1192</label><link rel=\"manifest\" href=\"//f9.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"49\" cy=\"47\" rx=\"46\" ry=\"45\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2092=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2092</u></textarea><title>t1192</title><iframe srcdoc=\"<i>s2092</i>\"></iframe>",
			"<area shape=\"open&#x1192",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3698_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3698_3698;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1198\"></slot></template></header></article>",
			"<em data-m1432=\"&#xD9E1;&#xE3F2;&#xE411;&amp;&lt;&gt;&quot;&apos;\" data-n1432=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"71,71,77,77\"/><label for=\"q\">v1198</label><link rel=\"manifest\" href=\"//f10.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"51\" cy=\"49\" rx=\"48\" ry=\"47\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2098=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2098</u></textarea><title>t1198</title><iframe srcdoc=\"<i>s2098</i>\"></iframe>",
			"<area shape=\"open&#x1198",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3704_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3704_3704;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1204\"></slot></template></header></article>",
			"<em data-m1438=\"&#xD9E7;&#xE3F8;&#xE417;&amp;&lt;&gt;&quot;&apos;\" data-n1438=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"73,73,79,79\"/><label for=\"q\">v1204</label><link rel=\"manifest\" href=\"//f11.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"53\" cy=\"51\" rx=\"50\" ry=\"49\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2104=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2104</u></textarea><title>t1204</title><iframe srcdoc=\"<i>s2104</i>\"></iframe>",
			"<area shape=\"open&#x1204",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3710_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3710_3710;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1210\"></slot></template></header></article>",
			"<em data-m1444=\"&#xD9ED;&#xE3FE;&#xE41D;&amp;&lt;&gt;&quot;&apos;\" data-n1444=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"75,75,81,81\"/><label for=\"q\">v1210</label><link rel=\"manifest\" href=\"//f12.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"55\" cy=\"53\" rx=\"52\" ry=\"51\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2110=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2110</u></textarea><title>t1210</title><iframe srcdoc=\"<i>s2110</i>\"></iframe>",
			"<area shape=\"open&#x1210",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3716_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3716_3716;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1216\"></slot></template></header></article>",
			"<em data-m1450=\"&#xD9F3;&#xE404;&#xE423;&amp;&lt;&gt;&quot;&apos;\" data-n1450=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"77,77,83,83\"/><label for=\"q\">v1216</label><link rel=\"manifest\" href=\"//f13.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"57\" cy=\"55\" rx=\"54\" ry=\"53\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2116=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2116</u></textarea><title>t1216</title><iframe srcdoc=\"<i>s2116</i>\"></iframe>",
			"<area shape=\"open&#x1216",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3722_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3722_3722;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1222\"></slot></template></header></article>",
			"<em data-m1456=\"&#xD9F9;&#xE40A;&#xE429;&amp;&lt;&gt;&quot;&apos;\" data-n1456=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"79,79,85,85\"/><label for=\"q\">v1222</label><link rel=\"manifest\" href=\"//f14.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"59\" cy=\"57\" rx=\"56\" ry=\"55\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2122=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2122</u></textarea><title>t1222</title><iframe srcdoc=\"<i>s2122</i>\"></iframe>",
			"<area shape=\"open&#x1222",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3728_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3728_3728;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1228\"></slot></template></header></article>",
			"<em data-m1462=\"&#xD9FF;&#xE410;&#xE42F;&amp;&lt;&gt;&quot;&apos;\" data-n1462=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"81,81,87,87\"/><label for=\"q\">v1228</label><link rel=\"manifest\" href=\"//f15.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"61\" cy=\"59\" rx=\"58\" ry=\"57\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2128=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2128</u></textarea><title>t1228</title><iframe srcdoc=\"<i>s2128</i>\"></iframe>",
			"<area shape=\"open&#x1228",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3734_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3734_3734;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1234\"></slot></template></header></article>",
			"<em data-m1468=\"&#xDA05;&#xE416;&#xE435;&amp;&lt;&gt;&quot;&apos;\" data-n1468=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"83,83,89,89\"/><label for=\"q\">v1234</label><link rel=\"manifest\" href=\"//f16.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"63\" cy=\"61\" rx=\"60\" ry=\"59\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2134=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2134</u></textarea><title>t1234</title><iframe srcdoc=\"<i>s2134</i>\"></iframe>",
			"<area shape=\"open&#x1234",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3740_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3740_3740;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1240\"></slot></template></header></article>",
			"<em data-m1474=\"&#xDA0B;&#xE41C;&#xE43B;&amp;&lt;&gt;&quot;&apos;\" data-n1474=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"85,85,91,91\"/><label for=\"q\">v1240</label><link rel=\"manifest\" href=\"//f17.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"65\" cy=\"63\" rx=\"62\" ry=\"61\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2140=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2140</u></textarea><title>t1240</title><iframe srcdoc=\"<i>s2140</i>\"></iframe>",
			"<area shape=\"open&#x1240",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3746_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3746_3746;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1246\"></slot></template></header></article>",
			"<em data-m1480=\"&#xDA11;&#xE422;&#xE441;&amp;&lt;&gt;&quot;&apos;\" data-n1480=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"87,87,93,93\"/><label for=\"q\">v1246</label><link rel=\"manifest\" href=\"//f18.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"67\" cy=\"65\" rx=\"64\" ry=\"63\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2146=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2146</u></textarea><title>t1246</title><iframe srcdoc=\"<i>s2146</i>\"></iframe>",
			"<area shape=\"open&#x1246",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3752_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3752_3752;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1252\"></slot></template></header></article>",
			"<em data-m1486=\"&#xDA17;&#xE428;&#xE447;&amp;&lt;&gt;&quot;&apos;\" data-n1486=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"89,89,95,95\"/><label for=\"q\">v1252</label><link rel=\"manifest\" href=\"//f19.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"69\" cy=\"67\" rx=\"66\" ry=\"65\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2152=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2152</u></textarea><title>t1252</title><iframe srcdoc=\"<i>s2152</i>\"></iframe>",
			"<area shape=\"open&#x1252",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3758_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3758_3758;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1258\"></slot></template></header></article>",
			"<em data-m1492=\"&#xDA1D;&#xE42E;&#xE44D;&amp;&lt;&gt;&quot;&apos;\" data-n1492=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"91,91,97,97\"/><label for=\"q\">v1258</label><link rel=\"manifest\" href=\"//f20.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"71\" cy=\"69\" rx=\"68\" ry=\"67\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2158=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2158</u></textarea><title>t1258</title><iframe srcdoc=\"<i>s2158</i>\"></iframe>",
			"<area shape=\"open&#x1258",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3764_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3764_3764;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1264\"></slot></template></header></article>",
			"<em data-m1498=\"&#xDA23;&#xE434;&#xE453;&amp;&lt;&gt;&quot;&apos;\" data-n1498=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"93,93,99,99\"/><label for=\"q\">v1264</label><link rel=\"manifest\" href=\"//f21.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"73\" cy=\"71\" rx=\"70\" ry=\"69\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2164=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2164</u></textarea><title>t1264</title><iframe srcdoc=\"<i>s2164</i>\"></iframe>",
			"<area shape=\"open&#x1264",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3770_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3770_3770;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1270\"></slot></template></header></article>",
			"<em data-m1504=\"&#xDA29;&#xE43A;&#xE459;&amp;&lt;&gt;&quot;&apos;\" data-n1504=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"95,95,101,101\"/><label for=\"q\">v1270</label><link rel=\"manifest\" href=\"//f22.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"75\" cy=\"73\" rx=\"72\" ry=\"71\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2170=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2170</u></textarea><title>t1270</title><iframe srcdoc=\"<i>s2170</i>\"></iframe>",
			"<area shape=\"open&#x1270",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3776_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3776_3776;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1276\"></slot></template></header></article>",
			"<em data-m1510=\"&#xDA2F;&#xE440;&#xE45F;&amp;&lt;&gt;&quot;&apos;\" data-n1510=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"97,97,103,103\"/><label for=\"q\">v1276</label><link rel=\"manifest\" href=\"//f23.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"77\" cy=\"75\" rx=\"74\" ry=\"73\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2176=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2176</u></textarea><title>t1276</title><iframe srcdoc=\"<i>s2176</i>\"></iframe>",
			"<area shape=\"open&#x1276",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3782_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3782_3782;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1282\"></slot></template></header></article>",
			"<em data-m1516=\"&#xDA35;&#xE446;&#xE465;&amp;&lt;&gt;&quot;&apos;\" data-n1516=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"99,99,105,105\"/><label for=\"q\">v1282</label><link rel=\"manifest\" href=\"//f24.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"79\" cy=\"77\" rx=\"76\" ry=\"75\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2182=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2182</u></textarea><title>t1282</title><iframe srcdoc=\"<i>s2182</i>\"></iframe>",
			"<area shape=\"open&#x1282",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3788_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3788_3788;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1288\"></slot></template></header></article>",
			"<em data-m1522=\"&#xDA3B;&#xE44C;&#xE46B;&amp;&lt;&gt;&quot;&apos;\" data-n1522=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"101,101,107,107\"/><label for=\"q\">v1288</label><link rel=\"manifest\" href=\"//f25.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"81\" cy=\"79\" rx=\"78\" ry=\"77\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2188=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2188</u></textarea><title>t1288</title><iframe srcdoc=\"<i>s2188</i>\"></iframe>",
			"<area shape=\"open&#x1288",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3794_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3794_3794;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1294\"></slot></template></header></article>",
			"<em data-m1528=\"&#xDA41;&#xE452;&#xE471;&amp;&lt;&gt;&quot;&apos;\" data-n1528=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"103,103,109,109\"/><label for=\"q\">v1294</label><link rel=\"manifest\" href=\"//f26.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"83\" cy=\"81\" rx=\"80\" ry=\"79\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2194=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2194</u></textarea><title>t1294</title><iframe srcdoc=\"<i>s2194</i>\"></iframe>",
			"<area shape=\"open&#x1294",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3800_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3800_3800;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1300\"></slot></template></header></article>",
			"<em data-m1534=\"&#xDA47;&#xE458;&#xE477;&amp;&lt;&gt;&quot;&apos;\" data-n1534=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"105,105,111,111\"/><label for=\"q\">v1300</label><link rel=\"manifest\" href=\"//f27.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"85\" cy=\"83\" rx=\"82\" ry=\"81\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2200=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2200</u></textarea><title>t1300</title><iframe srcdoc=\"<i>s2200</i>\"></iframe>",
			"<area shape=\"open&#x1300",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3806_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3806_3806;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1306\"></slot></template></header></article>",
			"<em data-m1540=\"&#xDA4D;&#xE45E;&#xE47D;&amp;&lt;&gt;&quot;&apos;\" data-n1540=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"107,107,113,113\"/><label for=\"q\">v1306</label><link rel=\"manifest\" href=\"//f28.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"87\" cy=\"85\" rx=\"84\" ry=\"83\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2206=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2206</u></textarea><title>t1306</title><iframe srcdoc=\"<i>s2206</i>\"></iframe>",
			"<area shape=\"open&#x1306",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3812_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3812_3812;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1312\"></slot></template></header></article>",
			"<em data-m1546=\"&#xDA53;&#xE464;&#xE483;&amp;&lt;&gt;&quot;&apos;\" data-n1546=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"109,109,115,115\"/><label for=\"q\">v1312</label><link rel=\"manifest\" href=\"//f29.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"89\" cy=\"87\" rx=\"86\" ry=\"85\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2212=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2212</u></textarea><title>t1312</title><iframe srcdoc=\"<i>s2212</i>\"></iframe>",
			"<area shape=\"open&#x1312",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3818_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3818_3818;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1318\"></slot></template></header></article>",
			"<em data-m1552=\"&#xDA59;&#xE46A;&#xE489;&amp;&lt;&gt;&quot;&apos;\" data-n1552=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"111,111,117,117\"/><label for=\"q\">v1318</label><link rel=\"manifest\" href=\"//f30.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"91\" cy=\"89\" rx=\"88\" ry=\"87\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2218=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2218</u></textarea><title>t1318</title><iframe srcdoc=\"<i>s2218</i>\"></iframe>",
			"<area shape=\"open&#x1318",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3824_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3824_3824;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1324\"></slot></template></header></article>",
			"<em data-m1558=\"&#xDA5F;&#xE470;&#xE48F;&amp;&lt;&gt;&quot;&apos;\" data-n1558=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"112,112,118,118\"/><label for=\"q\">v1324</label><link rel=\"manifest\" href=\"//f31.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"92\" cy=\"90\" rx=\"89\" ry=\"88\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2224=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2224</u></textarea><title>t1324</title><iframe srcdoc=\"<i>s2224</i>\"></iframe>",
			"<area shape=\"open&#x1324",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3830_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3830_3830;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1330\"></slot></template></header></article>",
			"<em data-m1564=\"&#xDA65;&#xE476;&#xE495;&amp;&lt;&gt;&quot;&apos;\" data-n1564=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"113,113,119,119\"/><label for=\"q\">v1330</label><link rel=\"manifest\" href=\"//f32.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"93\" cy=\"91\" rx=\"90\" ry=\"89\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2230=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2230</u></textarea><title>t1330</title><iframe srcdoc=\"<i>s2230</i>\"></iframe>",
			"<area shape=\"open&#x1330",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3836_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3836_3836;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1336\"></slot></template></header></article>",
			"<em data-m1570=\"&#xDA6B;&#xE47C;&#xE49B;&amp;&lt;&gt;&quot;&apos;\" data-n1570=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"114,114,120,120\"/><label for=\"q\">v1336</label><link rel=\"manifest\" href=\"//f33.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"94\" cy=\"92\" rx=\"91\" ry=\"90\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2236=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2236</u></textarea><title>t1336</title><iframe srcdoc=\"<i>s2236</i>\"></iframe>",
			"<area shape=\"open&#x1336",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3842_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3842_3842;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1342\"></slot></template></header></article>",
			"<em data-m1576=\"&#xDA71;&#xE482;&#xE4A1;&amp;&lt;&gt;&quot;&apos;\" data-n1576=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"115,115,121,121\"/><label for=\"q\">v1342</label><link rel=\"manifest\" href=\"//f34.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"95\" cy=\"93\" rx=\"92\" ry=\"91\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2242=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2242</u></textarea><title>t1342</title><iframe srcdoc=\"<i>s2242</i>\"></iframe>",
			"<area shape=\"open&#x1342",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3848_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3848_3848;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1348\"></slot></template></header></article>",
			"<em data-m1582=\"&#xDA77;&#xE488;&#xE4A7;&amp;&lt;&gt;&quot;&apos;\" data-n1582=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"116,116,122,122\"/><label for=\"q\">v1348</label><link rel=\"manifest\" href=\"//f35.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"96\" cy=\"94\" rx=\"93\" ry=\"92\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2248=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2248</u></textarea><title>t1348</title><iframe srcdoc=\"<i>s2248</i>\"></iframe>",
			"<area shape=\"open&#x1348",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3854_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3854_3854;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1354\"></slot></template></header></article>",
			"<em data-m1588=\"&#xDA7D;&#xE48E;&#xE4AD;&amp;&lt;&gt;&quot;&apos;\" data-n1588=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"117,117,123,123\"/><label for=\"q\">v1354</label><link rel=\"manifest\" href=\"//f36.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"97\" cy=\"95\" rx=\"94\" ry=\"93\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2254=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2254</u></textarea><title>t1354</title><iframe srcdoc=\"<i>s2254</i>\"></iframe>",
			"<area shape=\"open&#x1354",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3860_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3860_3860;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1360\"></slot></template></header></article>",
			"<em data-m1594=\"&#xDA83;&#xE494;&#xE4B3;&amp;&lt;&gt;&quot;&apos;\" data-n1594=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"118,118,124,124\"/><label for=\"q\">v1360</label><link rel=\"manifest\" href=\"//f37.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"98\" cy=\"96\" rx=\"95\" ry=\"94\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2260=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2260</u></textarea><title>t1360</title><iframe srcdoc=\"<i>s2260</i>\"></iframe>",
			"<area shape=\"open&#x1360",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3866_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3866_3866;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1366\"></slot></template></header></article>",
			"<em data-m1600=\"&#xDA89;&#xE49A;&#xE4B9;&amp;&lt;&gt;&quot;&apos;\" data-n1600=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"119,119,125,125\"/><label for=\"q\">v1366</label><link rel=\"manifest\" href=\"//f38.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"99\" cy=\"97\" rx=\"96\" ry=\"95\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2266=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2266</u></textarea><title>t1366</title><iframe srcdoc=\"<i>s2266</i>\"></iframe>",
			"<area shape=\"open&#x1366",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3872_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3872_3872;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1372\"></slot></template></header></article>",
			"<em data-m1606=\"&#xDA8F;&#xE4A0;&#xE4BF;&amp;&lt;&gt;&quot;&apos;\" data-n1606=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"120,120,126,126\"/><label for=\"q\">v1372</label><link rel=\"manifest\" href=\"//f39.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"100\" cy=\"98\" rx=\"97\" ry=\"96\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2272=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2272</u></textarea><title>t1372</title><iframe srcdoc=\"<i>s2272</i>\"></iframe>",
			"<area shape=\"open&#x1372",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3878_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3878_3878;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1378\"></slot></template></header></article>",
			"<em data-m1612=\"&#xDA95;&#xE4A6;&#xE4C5;&amp;&lt;&gt;&quot;&apos;\" data-n1612=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"121,121,127,127\"/><label for=\"q\">v1378</label><link rel=\"manifest\" href=\"//f40.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"101\" cy=\"99\" rx=\"98\" ry=\"97\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2278=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2278</u></textarea><title>t1378</title><iframe srcdoc=\"<i>s2278</i>\"></iframe>",
			"<area shape=\"open&#x1378",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3884_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3884_3884;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1384\"></slot></template></header></article>",
			"<em data-m1618=\"&#xDA9B;&#xE4AC;&#xE4CB;&amp;&lt;&gt;&quot;&apos;\" data-n1618=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"122,122,128,128\"/><label for=\"q\">v1384</label><link rel=\"manifest\" href=\"//f41.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"102\" cy=\"100\" rx=\"99\" ry=\"98\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2284=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2284</u></textarea><title>t1384</title><iframe srcdoc=\"<i>s2284</i>\"></iframe>",
			"<area shape=\"open&#x1384",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3890_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3890_3890;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1390\"></slot></template></header></article>",
			"<em data-m1624=\"&#xDAA1;&#xE4B2;&#xE4D1;&amp;&lt;&gt;&quot;&apos;\" data-n1624=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"123,123,129,129\"/><label for=\"q\">v1390</label><link rel=\"manifest\" href=\"//f42.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"103\" cy=\"101\" rx=\"100\" ry=\"99\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2290=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2290</u></textarea><title>t1390</title><iframe srcdoc=\"<i>s2290</i>\"></iframe>",
			"<area shape=\"open&#x1390",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3896_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3896_3896;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1396\"></slot></template></header></article>",
			"<em data-m1630=\"&#xDAA7;&#xE4B8;&#xE4D7;&amp;&lt;&gt;&quot;&apos;\" data-n1630=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"124,124,130,130\"/><label for=\"q\">v1396</label><link rel=\"manifest\" href=\"//f43.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"104\" cy=\"102\" rx=\"101\" ry=\"100\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2296=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2296</u></textarea><title>t1396</title><iframe srcdoc=\"<i>s2296</i>\"></iframe>",
			"<area shape=\"open&#x1396",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3902_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3902_3902;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1402\"></slot></template></header></article>",
			"<em data-m1636=\"&#xDAAD;&#xE4BE;&#xE4DD;&amp;&lt;&gt;&quot;&apos;\" data-n1636=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"125,125,131,131\"/><label for=\"q\">v1402</label><link rel=\"manifest\" href=\"//f44.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"105\" cy=\"103\" rx=\"102\" ry=\"101\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2302=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2302</u></textarea><title>t1402</title><iframe srcdoc=\"<i>s2302</i>\"></iframe>",
			"<area shape=\"open&#x1402",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3908_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3908_3908;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1408\"></slot></template></header></article>",
			"<em data-m1642=\"&#xDAB3;&#xE4C4;&#xE4E3;&amp;&lt;&gt;&quot;&apos;\" data-n1642=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"126,126,132,132\"/><label for=\"q\">v1408</label><link rel=\"manifest\" href=\"//f45.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"106\" cy=\"104\" rx=\"103\" ry=\"102\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2308=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2308</u></textarea><title>t1408</title><iframe srcdoc=\"<i>s2308</i>\"></iframe>",
			"<area shape=\"open&#x1408",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3914_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3914_3914;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1414\"></slot></template></header></article>",
			"<em data-m1648=\"&#xDAB9;&#xE4CA;&#xE4E9;&amp;&lt;&gt;&quot;&apos;\" data-n1648=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"127,127,133,133\"/><label for=\"q\">v1414</label><link rel=\"manifest\" href=\"//f46.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"107\" cy=\"105\" rx=\"104\" ry=\"103\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2314=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2314</u></textarea><title>t1414</title><iframe srcdoc=\"<i>s2314</i>\"></iframe>",
			"<area shape=\"open&#x1414",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3920_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3920_3920;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1420\"></slot></template></header></article>",
			"<em data-m1654=\"&#xDABF;&#xE4D0;&#xE4EF;&amp;&lt;&gt;&quot;&apos;\" data-n1654=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"128,128,134,134\"/><label for=\"q\">v1420</label><link rel=\"manifest\" href=\"//f47.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"108\" cy=\"106\" rx=\"105\" ry=\"104\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2320=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2320</u></textarea><title>t1420</title><iframe srcdoc=\"<i>s2320</i>\"></iframe>",
			"<area shape=\"open&#x1420",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3926_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3926_3926;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1426\"></slot></template></header></article>",
			"<em data-m1660=\"&#xDAC5;&#xE4D6;&#xE4F5;&amp;&lt;&gt;&quot;&apos;\" data-n1660=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"129,129,135,135\"/><label for=\"q\">v1426</label><link rel=\"manifest\" href=\"//f48.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"109\" cy=\"107\" rx=\"106\" ry=\"105\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2326=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2326</u></textarea><title>t1426</title><iframe srcdoc=\"<i>s2326</i>\"></iframe>",
			"<area shape=\"open&#x1426",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3932_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3932_3932;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1432\"></slot></template></header></article>",
			"<em data-m1666=\"&#xDACB;&#xE4DC;&#xE4FB;&amp;&lt;&gt;&quot;&apos;\" data-n1666=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"130,130,136,136\"/><label for=\"q\">v1432</label><link rel=\"manifest\" href=\"//f49.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"110\" cy=\"108\" rx=\"107\" ry=\"106\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2332=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2332</u></textarea><title>t1432</title><iframe srcdoc=\"<i>s2332</i>\"></iframe>",
			"<area shape=\"open&#x1432",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3938_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3938_3938;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1438\"></slot></template></header></article>",
			"<em data-m1672=\"&#xDAD1;&#xE4E2;&#xE501;&amp;&lt;&gt;&quot;&apos;\" data-n1672=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"131,131,137,137\"/><label for=\"q\">v1438</label><link rel=\"manifest\" href=\"//f50.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"111\" cy=\"109\" rx=\"108\" ry=\"107\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2338=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2338</u></textarea><title>t1438</title><iframe srcdoc=\"<i>s2338</i>\"></iframe>",
			"<area shape=\"open&#x1438",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3944_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3944_3944;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1444\"></slot></template></header></article>",
			"<em data-m1678=\"&#xDAD7;&#xE4E8;&#xE507;&amp;&lt;&gt;&quot;&apos;\" data-n1678=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"132,132,138,138\"/><label for=\"q\">v1444</label><link rel=\"manifest\" href=\"//f51.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"112\" cy=\"110\" rx=\"109\" ry=\"108\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2344=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2344</u></textarea><title>t1444</title><iframe srcdoc=\"<i>s2344</i>\"></iframe>",
			"<area shape=\"open&#x1444",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3950_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3950_3950;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1450\"></slot></template></header></article>",
			"<em data-m1684=\"&#xDADD;&#xE4EE;&#xE50D;&amp;&lt;&gt;&quot;&apos;\" data-n1684=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"133,133,139,139\"/><label for=\"q\">v1450</label><link rel=\"manifest\" href=\"//f52.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"113\" cy=\"111\" rx=\"110\" ry=\"109\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2350=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2350</u></textarea><title>t1450</title><iframe srcdoc=\"<i>s2350</i>\"></iframe>",
			"<area shape=\"open&#x1450",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3956_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3956_3956;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1456\"></slot></template></header></article>",
			"<em data-m1690=\"&#xDAE3;&#xE4F4;&#xE513;&amp;&lt;&gt;&quot;&apos;\" data-n1690=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"134,134,140,140\"/><label for=\"q\">v1456</label><link rel=\"manifest\" href=\"//f53.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"114\" cy=\"112\" rx=\"111\" ry=\"110\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2356=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2356</u></textarea><title>t1456</title><iframe srcdoc=\"<i>s2356</i>\"></iframe>",
			"<area shape=\"open&#x1456",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3962_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3962_3962;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1462\"></slot></template></header></article>",
			"<em data-m1696=\"&#xDAE9;&#xE4FA;&#xE519;&amp;&lt;&gt;&quot;&apos;\" data-n1696=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"135,135,141,141\"/><label for=\"q\">v1462</label><link rel=\"manifest\" href=\"//f54.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"115\" cy=\"113\" rx=\"112\" ry=\"111\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2362=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2362</u></textarea><title>t1462</title><iframe srcdoc=\"<i>s2362</i>\"></iframe>",
			"<area shape=\"open&#x1462",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3968_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3968_3968;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1468\"></slot></template></header></article>",
			"<em data-m1702=\"&#xDAEF;&#xE500;&#xE51F;&amp;&lt;&gt;&quot;&apos;\" data-n1702=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"136,136,142,142\"/><label for=\"q\">v1468</label><link rel=\"manifest\" href=\"//f55.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"116\" cy=\"114\" rx=\"113\" ry=\"112\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2368=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2368</u></textarea><title>t1468</title><iframe srcdoc=\"<i>s2368</i>\"></iframe>",
			"<area shape=\"open&#x1468",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3974_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3974_3974;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1474\"></slot></template></header></article>",
			"<em data-m1708=\"&#xDAF5;&#xE506;&#xE525;&amp;&lt;&gt;&quot;&apos;\" data-n1708=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"137,137,143,143\"/><label for=\"q\">v1474</label><link rel=\"manifest\" href=\"//f56.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"117\" cy=\"115\" rx=\"114\" ry=\"113\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2374=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2374</u></textarea><title>t1474</title><iframe srcdoc=\"<i>s2374</i>\"></iframe>",
			"<area shape=\"open&#x1474",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3980_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3980_3980;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1480\"></slot></template></header></article>",
			"<em data-m1714=\"&#xDAFB;&#xE50C;&#xE52B;&amp;&lt;&gt;&quot;&apos;\" data-n1714=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"138,138,144,144\"/><label for=\"q\">v1480</label><link rel=\"manifest\" href=\"//f57.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"118\" cy=\"116\" rx=\"115\" ry=\"114\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2380=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2380</u></textarea><title>t1480</title><iframe srcdoc=\"<i>s2380</i>\"></iframe>",
			"<area shape=\"open&#x1480",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3986_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3986_3986;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1486\"></slot></template></header></article>",
			"<em data-m1720=\"&#xDB01;&#xE512;&#xE531;&amp;&lt;&gt;&quot;&apos;\" data-n1720=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"139,139,145,145\"/><label for=\"q\">v1486</label><link rel=\"manifest\" href=\"//f58.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"119\" cy=\"117\" rx=\"116\" ry=\"115\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2386=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2386</u></textarea><title>t1486</title><iframe srcdoc=\"<i>s2386</i>\"></iframe>",
			"<area shape=\"open&#x1486",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3992_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3992_3992;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootslotassignment=\"named\"><slot name=\"s1492\"></slot></template></header></article>",
			"<em data-m1726=\"&#xDB07;&#xE518;&#xE537;&amp;&lt;&gt;&quot;&apos;\" data-n1726=\"\u{03fa}\u{298e}\u{1f9b7}\"></em>",
			"<area shape=\"rect\" coords=\"140,140,146,146\"/><label for=\"q\">v1492</label><link rel=\"manifest\" href=\"//f59.example/app.webmanifest\"/><input type=\"date\"/><meta name=\"robots\"/>",
			"<svg><g><ellipse cx=\"120\" cy=\"118\" rx=\"117\" ry=\"116\" stroke=\"teal\" fill=\"none\"/></g></svg>",
			"<script>const r2392=\"</script><style></style>\";</script><style>nav{content:\"</style>\"}</style>",
			"<textarea><u>raw2392</u></textarea><title>t1492</title><iframe srcdoc=\"<i>s2392</i>\"></iframe>",
			"<area shape=\"open&#x1492",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave3998_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x3998_3998;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><template shadowrootmode=\"closed\" shadowrootdelegatesfocus><slot name=\"s3998\"></slot></template></section></main>",
			"<strong data-m3998=\"&#xD83D;&#xDE00;&#xE123;&amp;&lt;&gt;&quot;&apos;\" data-n3998=\"\u{03e8}\u{27c4}\u{1f680}\"></strong>",
			"<img src=\"//cdn3998.example/a.webp\" srcset=\"//a 1x, //b 2x\" loading=\"lazy\" decoding=\"async\"/><meter min=\"0\" max=\"10\" value=\"7\"></meter>",
			"<svg><defs><filter id=\"f3998\"><feGaussianBlur stdDeviation=\"2\"/></filter></defs></svg>",
			"<script>const r3998=\"</script><textarea></textarea>\";</script><style>main{content:\"</style>\"}</style>",
			"<noscript><img src=\"x\"></noscript><title>t3998</title><iframe srcdoc=\"<b>s3998</b>\"></iframe>",
			"<img src=\"open&#x3998",
			"</section",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4004_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4004_4004;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<aside><nav><template shadowrootmode=\"open\" shadowrootslotassignment=\"manual\"><slot name=\"s4004\"></slot></template></nav></aside>",
			"<span data-m4004=\"&#xD801;&#xDC37;&#xE200;&amp;&lt;&gt;&quot;&apos;\" data-n4004=\"\u{0404}\u{2999}\u{1f4a1}\"></span>",
			"<form action=\"/submit4004\" method=\"post\"><fieldset disabled><legend>l4004</legend><input type=\"email\" required/></fieldset></form>",
			"<svg><path d=\"M0 0 L40 40 Z\" stroke=\"navy\" fill=\"none\"/><circle cx=\"10\" cy=\"10\" r=\"5\"/></svg>",
			"<script>const r4004=\"</script><title></title>\";</script><style>aside{content:\"</style>\"}</style>",
			"<xmp><div>raw4004</div></xmp><title>t4004</title><iframe srcdoc=\"<p>s4004</p>\"></iframe>",
			"<form action=\"open&#x4004",
			"</aside",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4010_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4010_4010;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<footer><address><template shadowrootmode=\"open\" shadowrootserializable><slot name=\"s4010\"></slot></template></address></footer>",
			"<mark data-m4010=\"&#xD83E;&#xDD16;&#xE300;&amp;&lt;&gt;&quot;&apos;\" data-n4010=\"\u{0410}\u{29a0}\u{1f525}\"></mark>",
			"<video controls muted playsinline poster=\"//cdn4010.example/p.jpg\"><source src=\"//cdn4010.example/v.mp4\" type=\"video/mp4\"/></video>",
			"<svg><linearGradient id=\"g4010\"><stop offset=\"0%\" stop-color=\"red\"/><stop offset=\"100%\" stop-color=\"blue\"/></linearGradient></svg>",
			"<script>const r4010=\"</script><noembed></noembed>\";</script><style>footer{content:\"</style>\"}</style>",
			"<noframes><p>raw4010</p></noframes><title>t4010</title><iframe srcdoc=\"<span>s4010</span>\"></iframe>",
			"<video poster=\"open&#x4010",
			"</address",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4016_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4016_4016;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<details open><summary>s4016</summary><template shadowrootmode=\"closed\" shadowrootclonable><slot name=\"n4016\"></slot></template></details>",
			"<abbr data-m4016=\"&#xD83D;&#xDC7D;&#xE400;&amp;&lt;&gt;&quot;&apos;\" data-n4016=\"\u{0420}\u{29b0}\u{1f30a}\"></abbr>",
			"<dialog open><menu><li><button formaction=\"//f4016.example\" formmethod=\"dialog\">ok</button></li></menu></dialog>",
			"<svg><clipPath id=\"cp4016\"><rect x=\"0\" y=\"0\" width=\"16\" height=\"16\" rx=\"4\"/></clipPath></svg>",
			"<script>const r4016=\"</script><plaintext></plaintext>\";</script><style>dialog{content:\"</style>\"}</style>",
			"<textarea><b>raw4016</b></textarea><title>t4016</title><iframe srcdoc=\"<em>s4016</em>\"></iframe>",
			"<dialog data-x=\"open&#x4016",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4022_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4022_4022;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<figure><figcaption>f4022</figcaption><template shadowrootmode=\"open\" shadowrootdelegatesfocus><slot name=\"n4022\"></slot></template></figure>",
			"<kbd data-m4022=\"&#xD83D;&#xDE80;&#xE500;&amp;&lt;&gt;&quot;&apos;\" data-n4022=\"\u{0430}\u{29c0}\u{1f31f}\"></kbd>",
			"<table border=\"0\"><caption>c4022</caption><thead><tr><th scope=\"col\">h</th></tr></thead><tbody><tr><td colspan=\"1\">v</td></tr></tbody></table>",
			"<svg><mask id=\"mk4022\"><polygon points=\"0,0 10,0 5,10\" fill=\"white\"/></mask></svg>",
			"<script>const r4022=\"</script><style></style>\";</script><style>figure{content:\"</style>\"}</style>",
			"<iframe sandbox=\"allow-scripts\" srcdoc=\"<div>s4022</div>\"></iframe><title>t4022</title>",
			"<table data-y=\"open&#x4022",
			"</figure",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4028_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4028_4028;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<picture><source srcset=\"//cdn4028.example/a.avif\" type=\"image/avif\"/><img src=\"//cdn4028.example/a.jpg\" alt=\"p4028\"/></picture>",
			"<var data-m4028=\"&#xD83D;&#xDCBB;&#xE600;&amp;&lt;&gt;&quot;&apos;\" data-n4028=\"\u{0440}\u{29d0}\u{1f389}\"></var>",
			"<template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootclonable><slot name=\"s4028\"></slot></template>",
			"<svg><symbol id=\"sym4028\" viewBox=\"0 0 24 24\"><polyline points=\"2,2 12,18 22,2\" stroke=\"gold\"/></symbol></svg>",
			"<script>const r4028=\"</script><textarea></textarea>\";</script><style>picture{content:\"</style>\"}</style>",
			"<math><mrow><mi>x</mi><mo>=</mo><mn>4028</mn></mrow></math><title>t4028</title>",
			"<picture><source srcset=\"open&#x4028",
			"</picture",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4034_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4034_4034;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<select multiple size=\"4\"><optgroup label=\"g4034\"><option value=\"1\" selected>a</option><option value=\"2\">b</option></optgroup></select>",
			"<output data-m4034=\"&#xD83D;&#xDE09;&#xE700;&amp;&lt;&gt;&quot;&apos;\" data-n4034=\"\u{0450}\u{29e0}\u{1f3b5}\"></output>",
			"<template shadowrootmode=\"open\" shadowrootslotassignment=\"named\"><slot name=\"s4034\"></slot></template>",
			"<svg><use href=\"#sym4034\" x=\"4\" y=\"4\" width=\"16\" height=\"16\"/><rect x=\"0\" y=\"0\" width=\"24\" height=\"24\"/></svg>",
			"<script>const r4034=\"</script><style></style>\";</script><style>select{content:\"</style>\"}</style>",
			"<audio controls preload=\"metadata\"><source src=\"//cdn4034.example/a.ogg\" type=\"audio/ogg\"/></audio><title>t4034</title>",
			"<select data-z=\"open&#x4034",
			"</optgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4040_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4040_4040;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<canvas width=\"320\" height=\"240\"><template shadowrootmode=\"closed\" shadowrootserializable><slot name=\"s4040\"></slot></template></canvas>",
			"<samp data-m4040=\"&#xD83E;&#xDDE0;&#xE800;&amp;&lt;&gt;&quot;&apos;\" data-n4040=\"\u{0460}\u{29f0}\u{1f3c6}\"></samp>",
			"<progress value=\"40\" max=\"100\"></progress><datalist id=\"dl4040\"><option value=\"a\"/><option value=\"b\"/></datalist>",
			"<svg><radialGradient id=\"rg4040\"><stop offset=\"0%\" stop-color=\"white\"/><stop offset=\"100%\" stop-color=\"black\"/></radialGradient></svg>",
			"<script>const r4040=\"</script><title></title>\";</script><style>canvas{content:\"</style>\"}</style>",
			"<iframe loading=\"lazy\" referrerpolicy=\"no-referrer\" srcdoc=\"<span>s4040</span>\"></iframe>",
			"<canvas width=\"open&#x4040",
			"</datalist",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4046_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4046_4046;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><time datetime=\"2027-01-02\">t4046</time><template shadowrootmode=\"open\" shadowrootclonable><slot name=\"s4046\"></slot></template></article>",
			"<code data-m4046=\"&#xD83D;&#xDE0E;&#xE900;&amp;&lt;&gt;&quot;&apos;\" data-n4046=\"\u{0470}\u{2a00}\u{1f408}\"></code>",
			"<object data=\"//cdn4046.example/app.svg\" type=\"image/svg+xml\"><param name=\"p\" value=\"4046\"/></object>",
			"<svg><pattern id=\"pt4046\" width=\"8\" height=\"8\" patternUnits=\"userSpaceOnUse\"><circle cx=\"4\" cy=\"4\" r=\"2\"/></pattern></svg>",
			"<script>const r4046=\"</script><textarea></textarea>\";</script><style>article{content:\"</style>\"}</style>",
			"<embed src=\"//cdn4046.example/x\" type=\"text/plain\"/><title>t4046</title>",
			"<object data=\"open&#x4046",
			"</pattern",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4052_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4052_4052;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><nav aria-label=\"n4052\"><a href=\"//a4052.example\" rel=\"noopener\">x</a></nav></header></main>",
			"<ruby data-m4052=\"&#xD83D;&#xDE18;&#xEA00;&amp;&lt;&gt;&quot;&apos;\" data-n4052=\"\u{0480}\u{2a10}\u{1f431}\">漢<rt>kan</rt></ruby>",
			"<template shadowrootmode=\"open\" shadowrootdelegatesfocus><slot name=\"s4052\"></slot></template>",
			"<svg><g transform=\"scale(2)\"><path d=\"M1 1 H10 V10 H1 Z\" fill=\"teal\"/></g></svg>",
			"<script>const r4052=\"</script><style></style>\";</script><style>ruby{content:\"</style>\"}</style>",
			"<bdi dir=\"auto\">u4052</bdi><wbr/><title>t4052</title>",
			"<nav aria-label=\"open&#x4052",
			"</ruby",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4058_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4058_4058;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<section><dl><dt>k4058</dt><dd><template shadowrootmode=\"closed\" shadowrootclonable><slot name=\"s4058\"></slot></template></dd></dl></section>",
			"<dfn data-m4058=\"&#xD83D;&#xDE01;&#xEB00;&amp;&lt;&gt;&quot;&apos;\" data-n4058=\"\u{0490}\u{2a20}\u{1f436}\"></dfn>",
			"<link rel=\"preload\" as=\"font\" type=\"font/woff2\" crossorigin=\"anonymous\" href=\"//cdn4058.example/f.woff2\"/>",
			"<svg><text x=\"10\" y=\"20\" font-size=\"12\">t4058<tspan dx=\"2\">u</tspan></text></svg>",
			"<script>const r4058=\"</script><title></title>\";</script><style>dfn{content:\"</style>\"}</style>",
			"<fieldset><legend>l4058</legend><input type=\"range\" min=\"0\" max=\"100\" step=\"5\"/></fieldset>",
			"<link rel=\"preload\" href=\"open&#x4058",
			"</fieldset",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4064_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4064_4064;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<header><hgroup><h1>h4064</h1><p>sub</p></hgroup><template shadowrootmode=\"open\" shadowrootclonable><slot name=\"s4064\"></slot></template></header>",
			"<abbr data-m4064=\"&#xD83D;&#xDC2F;&#xEC00;&amp;&lt;&gt;&quot;&apos;\" data-n4064=\"\u{04a0}\u{2a30}\u{1f43c}\"></abbr>",
			"<search><form role=\"search\" action=\"/s4064\"><input type=\"search\" enterkeyhint=\"search\"/></form></search>",
			"<svg><defs><marker id=\"m4064\" markerWidth=\"6\" markerHeight=\"6\"><path d=\"M0 0 L6 3 L0 6 Z\"/></marker></defs></svg>",
			"<script>const r4064=\"</script><textarea></textarea>\";</script><style>search{content:\"</style>\"}</style>",
			"<slot name=\"fallback4064\"><span>fb</span></slot><title>t4064</title>",
			"<search data-q=\"open&#x4064",
			"</hgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4070_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4070_4070;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section aria-roledescription=\"carousel\"><template shadowrootmode=\"closed\" shadowrootdelegatesfocus><slot name=\"s4070\"></slot></template></section></main>",
			"<em data-m4070=\"&#xD83D;&#xDC0E;&#xED00;&amp;&lt;&gt;&quot;&apos;\" data-n4070=\"\u{04b0}\u{2a40}\u{1f440}\"></em>",
			"<dialog popover=\"auto\" id=\"pop4070\"><button popovertarget=\"pop4070\" popovertargetaction=\"hide\">close</button></dialog>",
			"<svg><switch><foreignObject x=\"0\" y=\"0\" width=\"50\" height=\"20\"><div>fo4070</div></foreignObject></switch></svg>",
			"<script>const r4070=\"</script><style></style>\";</script><style>dialog{content:\"</style>\"}</style>",
			"<time datetime=\"PT1H30M\">90m</time><data value=\"4070\">v</data><title>t4070</title>",
			"<dialog popover=\"open&#x4070",
			"</foreignObject",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4076_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4076_4076;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><details name=\"acc4076\"><summary>s4076</summary><p>body</p></details></aside></article>",
			"<span data-m4076=\"&#xD83D;&#xDE04;&#xEE00;&amp;&lt;&gt;&quot;&apos;\" data-n4076=\"\u{04c0}\u{2a50}\u{1f451}\"></span>",
			"<template shadowrootmode=\"open\" shadowrootclonable shadowrootserializable><slot name=\"s4076\"></slot></template>",
			"<svg><g clip-path=\"url(#cp4076)\"><ellipse cx=\"10\" cy=\"10\" rx=\"8\" ry=\"4\"/></g></svg>",
			"<script>const r4076=\"</script><textarea></textarea>\";</script><style>details{content:\"</style>\"}</style>",
			"<form novalidate><input type=\"url\" autocomplete=\"url\" spellcheck=\"false\"/></form><title>t4076</title>",
			"<details name=\"open&#x4076",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4082_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4082_4082;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><template shadowrootmode=\"closed\" shadowrootclonable><slot name=\"s4082\"></slot></template></article></main>",
			"<i data-m4082=\"&#xD83D;&#xDE0A;&#xEF00;&amp;&lt;&gt;&quot;&apos;\" data-n4082=\"\u{04d0}\u{2a60}\u{1f464}\"></i>",
			"<select><option value=\"4082\"><hr/></option></select><button type=\"submit\">go</button>",
			"<svg><defs><feColorMatrix type=\"saturate\" values=\"0.5\"/></defs></svg>",
			"<script>const r4082=\"</script><title></title>\";</script><style>i{content:\"</style>\"}</style>",
			"<iframe srcdoc=\"<p>s4082</p>\" sandbox=\"allow-same-origin\"></iframe>",
			"<select><option value=\"open&#x4082",
			"</article",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4088_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4088_4088;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><h1 id=\"h4088\">title</h1><template shadowrootmode=\"open\"><slot name=\"s4088\"></slot></template></header></article>",
			"<b data-m4088=\"&#xD83D;&#xDE12;&#xF000;&amp;&lt;&gt;&quot;&apos;\" data-n4088=\"\u{04e0}\u{2a70}\u{1f47b}\"></b>",
			"<form method=\"dialog\"><button formnovalidate value=\"ok4088\">ok</button></form>",
			"<svg><defs><clipPath id=\"c4088\"><circle cx=\"8\" cy=\"8\" r=\"8\"/></clipPath></defs></svg>",
			"<script>const r4088=\"</script><textarea></textarea>\";</script><style>b{content:\"</style>\"}</style>",
			"<details><summary>sum4088</summary><div>body</div></details><title>t4088</title>",
			"<button formnovalidate value=\"open&#x4088",
			"</summary",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4094_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4094_4094;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><figure><img src=\"//cdn4094.example/a.webp\" width=\"100\" height=\"80\" alt=\"f4094\"/><figcaption>cap</figcaption></figure></main>",
			"<q data-m4094=\"&#xD83D;&#xDE1C;&#xF100;&amp;&lt;&gt;&quot;&apos;\" data-n4094=\"\u{04f0}\u{2a80}\u{1f48e}\">quote</q>",
			"<template shadowrootmode=\"closed\" shadowrootdelegatesfocus shadowrootslotassignment=\"named\"><slot name=\"s4094\"></slot></template>",
			"<svg><defs><linearGradient id=\"lg4094\"><stop offset=\"0%\" stop-color=\"#000\"/></linearGradient></defs></svg>",
			"<script>const r4094=\"</script><style></style>\";</script><style>q{content:\"</style>\"}</style>",
			"<video poster=\"//cdn4094.example/p.png\" playsinline><track kind=\"captions\" srclang=\"en\" label=\"EN\"/></video>",
			"<video poster=\"open&#x4094",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4100_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4100_4100;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><article><header><h1>w4100</h1></header><template shadowrootmode=\"open\" shadowrootclonable><slot name=\"s4100\"></slot></template></article></section></main>",
			"<span data-m4100=\"&#xD83D;&#xDE80;&#xF200;&amp;&lt;&gt;&quot;&apos;\" data-n4100=\"\u{0500}\u{2a90}\u{1f4af}\">4100</span>",
			"<form action=\"/w4100\" method=\"post\"><input type=\"password\" autocomplete=\"new-password\" required/><button type=\"submit\">ok</button></form>",
			"<svg viewBox=\"0 0 100 100\"><g><circle cx=\"50\" cy=\"50\" r=\"40\" fill=\"none\" stroke=\"indigo\"/></g></svg>",
			"<script>const r4100=\"</script><textarea></textarea>\";</script><style>main{content:\"</style>\"}</style>",
			"<iframe srcdoc=\"<div>w4100</div>\" loading=\"lazy\"></iframe><title>t4100</title>",
			"<form action=\"open&#x4100",
			"</header",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4106_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4106_4106;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><nav><template shadowrootmode=\"closed\" shadowrootdelegatesfocus><slot name=\"s4106\"></slot></template></nav></aside></article>",
			"<code data-m4106=\"&#xD83D;&#xDE00;&#xF300;&amp;&lt;&gt;&quot;&apos;\" data-n4106=\"\u{0510}\u{2aa0}\u{1f500}\">4106</code>",
			"<table cellspacing=\"0\" cellpadding=\"0\"><tbody><tr><td headers=\"h1\">cell</td></tr></tbody></table>",
			"<svg><g opacity=\"0.8\"><rect x=\"2\" y=\"2\" width=\"12\" height=\"12\" rx=\"2\"/></g></svg>",
			"<script>const r4106=\"</script><style></style>\";</script><style>table{content:\"</style>\"}</style>",
			"<details><summary>s4106</summary><p>p</p></details><title>t4106</title>",
			"<td headers=\"open&#x4106",
			"</tbody",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4112_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4112_4112;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><template shadowrootmode=\"open\" shadowrootclonable shadowrootserializable><slot name=\"s4112\"></slot></template></header></main>",
			"<mark data-m4112=\"&#xD83D;&#xDE09;&#xF400;&amp;&lt;&gt;&quot;&apos;\" data-n4112=\"\u{0520}\u{2ab0}\u{1f511}\">4112</mark>",
			"<input type=\"datetime-local\" min=\"2027-01-01T00:00\" max=\"2027-12-31T23:59\" step=\"60\"/>",
			"<svg><defs><filter id=\"fl4112\"><feOffset dx=\"2\" dy=\"2\"/></filter></defs></svg>",
			"<script>const r4112=\"</script><textarea></textarea>\";</script><style>mark{content:\"</style>\"}</style>",
			"<fieldset disabled><legend>lg4112</legend><input type=\"text\" value=\"v\"/></fieldset><title>t4112</title>",
			"<input type=\"datetime-local\" min=\"open&#x4112",
			"</filter",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4118_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4118_4118;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><hgroup><h2>h4118</h2><p>lead</p></hgroup><template shadowrootmode=\"closed\"><slot name=\"s4118\"></slot></template></header></article>",
			"<var data-m4118=\"&#xD83D;&#xDE18;&#xF500;&amp;&lt;&gt;&quot;&apos;\" data-n4118=\"\u{0530}\u{2ac0}\u{1f522}\">4118</var>",
			"<output for=\"a b\" form=\"f4118\" name=\"res\">0</output><meter value=\"0.6\" optimum=\"0.8\"></meter>",
			"<svg><defs><clipPath id=\"cp4118\"><polygon points=\"0,0 10,5 0,10\"/></clipPath></defs></svg>",
			"<script>const r4118=\"</script><style></style>\";</script><style>output{content:\"</style>\"}</style>",
			"<noscript><link rel=\"stylesheet\" href=\"//cdn4118.example/a.css\"/></noscript><title>t4118</title>",
			"<output for=\"open&#x4118",
			"</hgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4124_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4124_4124;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><section><figure><picture><source srcset=\"//cdn4124.example/a.avif\" type=\"image/avif\"/><img src=\"//cdn4124.example/a.jpg\" alt=\"p4124\"/></picture><figcaption>f4124</figcaption></figure></section></main>",
			"<abbr data-m4124=\"&#xD83D;&#xDE01;&#xF600;&amp;&lt;&gt;&quot;&apos;\" data-n4124=\"\u{0540}\u{2ad0}\u{1f525}\">4124</abbr>",
			"<template shadowrootmode=\"open\" shadowrootclonable shadowrootdelegatesfocus><slot name=\"s4124\"></slot></template>",
			"<svg><defs><radialGradient id=\"rg4124\"><stop offset=\"0%\" stop-color=\"#fff\"/><stop offset=\"100%\" stop-color=\"#000\"/></radialGradient></defs></svg>",
			"<script>const r4124=\"</script><textarea></textarea>\";</script><style>abbr{content:\"</style>\"}</style>",
			"<dialog open><form method=\"dialog\"><button value=\"4124\">close</button></form></dialog><title>t4124</title>",
			"<dialog open><form method=\"open&#x4124",
			"</figcaption",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4130_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4130_4130;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><nav><section><h3>w4130</h3></section><template shadowrootmode=\"open\"><slot name=\"s4130\"></slot></template></nav></aside></article>",
			"<span data-m4130=\"&#xD83D;&#xDE04;&#xF700;&amp;&lt;&gt;&quot;&apos;\" data-n4130=\"\u{0550}\u{2ae0}\u{1f527}\">4130</span>",
			"<search><form role=\"search\"><input type=\"search\" enterkeyhint=\"search\" placeholder=\"find\"/></form></search>",
			"<svg><defs><marker id=\"mk4130\" markerWidth=\"8\" markerHeight=\"8\"><path d=\"M0 0 L8 4 L0 8 Z\"/></marker></defs></svg>",
			"<script>const r4130=\"</script><textarea></textarea>\";</script><style>search{content:\"</style>\"}</style>",
			"<iframe srcdoc=\"<p>w4130</p>\" allow=\"fullscreen\"></iframe><title>t4130</title>",
			"<input type=\"search\" placeholder=\"open&#x4130",
			"</marker",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4136_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4136_4136;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><nav><a href=\"/w4136\" aria-current=\"page\">4136</a></nav></header><template shadowrootmode=\"closed\"><slot name=\"s4136\"></slot></template></main>",
			"<dfn data-m4136=\"&#xD83D;&#xDE09;&#xF800;&amp;&lt;&gt;&quot;&apos;\" data-n4136=\"\u{0560}\u{2af0}\u{1f52e}\">4136</dfn>",
			"<progress value=\"36\" max=\"100\"></progress><datalist id=\"dl4136\"><option value=\"x\"/></datalist>",
			"<svg><defs><pattern id=\"p4136\" width=\"4\" height=\"4\"><rect width=\"2\" height=\"2\"/></pattern></defs></svg>",
			"<script>const r4136=\"</script><style></style>\";</script><style>dfn{content:\"</style>\"}</style>",
			"<ruby>語<rt>go</rt><rp>(</rp></ruby><title>t4136</title>",
			"<datalist id=\"open&#x4136",
			"</pattern",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4142_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4142_4142;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><aside><nav><a href=\"/w4142\" download=\"f4142.txt\">4142</a></nav></aside><template shadowrootmode=\"open\"><slot name=\"s4142\"></slot></template></article>",
			"<em data-m4142=\"&#xD83D;&#xDE12;&#xF900;&amp;&lt;&gt;&quot;&apos;\" data-n4142=\"\u{0570}\u{2b00}\u{1f600}\">4142</em>",
			"<select required><optgroup label=\"g4142\"><option value=\"1\">one</option></optgroup></select>",
			"<svg><g stroke-linecap=\"round\"><line x1=\"0\" y1=\"0\" x2=\"10\" y2=\"10\" stroke=\"black\"/></g></svg>",
			"<script>const r4142=\"</script><style></style>\";</script><style>em{content:\"</style>\"}</style>",
			"<dialog><form method=\"dialog\"><button type=\"submit\">ok</button></form></dialog><title>t4142</title>",
			"<optgroup label=\"open&#x4142",
			"</select",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4148_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4148_4148;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><hgroup><h1>w4148</h1><p>sub</p></hgroup><template shadowrootmode=\"closed\"><slot name=\"s4148\"></slot></template></header></main>",
			"<bdi data-m4148=\"&#xD83D;&#xDE1C;&#xFA00;&amp;&lt;&gt;&quot;&apos;\" data-n4148=\"\u{0580}\u{2b10}\u{1f60a}\">4148</bdi>",
			"<video controls muted poster=\"//cdn4148.example/p.jpg\"><source src=\"//cdn4148.example/v.webm\" type=\"video/webm\"/></video>",
			"<svg><defs><linearGradient id=\"lg4148\"><stop offset=\"50%\" stop-color=\"green\"/></linearGradient></defs></svg>",
			"<script>const r4148=\"</script><textarea></textarea>\";</script><style>bdi{content:\"</style>\"}</style>",
			"<canvas width=\"64\" height=\"64\">fallback</canvas><title>t4148</title>",
			"<video poster=\"open&#x4148",
			"</canvas",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4154_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4154_4154;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><h2>w4154</h2></header><section><p>text</p><template shadowrootmode=\"open\"><slot name=\"s4154\"></slot></template></section></article>",
			"<kbd data-m4154=\"&#xD83D;&#xDE04;&#xFB00;&amp;&lt;&gt;&quot;&apos;\" data-n4154=\"\u{0590}\u{2b20}\u{1f60e}\">4154</kbd>",
			"<audio controls loop><source src=\"//cdn4154.example/a.mp3\" type=\"audio/mpeg\"/></audio>",
			"<svg><g fill-rule=\"evenodd\"><path d=\"M0 0 H10 V10 H0 Z\" fill=\"navy\"/></g></svg>",
			"<script>const r4154=\"</script><style></style>\";</script><style>kbd{content:\"</style>\"}</style>",
			"<details open><summary>s4154</summary><div>d</div></details><title>t4154</title>",
			"<audio controls loop><source src=\"open&#x4154",
			"</audio",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4160_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4160_4160;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><article><header><h3>w4160</h3></header><template shadowrootmode=\"closed\" shadowrootdelegatesfocus><slot name=\"s4160\"></slot></template></article></main>",
			"<span data-m4160=\"&#xD83D;&#xDE0A;&#xFC00;&amp;&lt;&gt;&quot;&apos;\" data-n4160=\"\u{05a0}\u{2b30}\u{1f618}\">4160</span>",
			"<form action=\"/w4160\" enctype=\"multipart/form-data\"><input type=\"file\" accept=\"image/*\" multiple/></form>",
			"<svg><g stroke-dasharray=\"4 2\"><circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"none\" stroke=\"teal\"/></g></svg>",
			"<script>const r4160=\"</script><textarea></textarea>\";</script><style>form{content:\"</style>\"}</style>",
			"<object data=\"//cdn4160.example/o\" type=\"text/plain\">fb</object><title>t4160</title>",
			"<input type=\"file\" accept=\"open&#x4160",
			"</object",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4166_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4166_4166;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><nav><ul><li><a href=\"/w4166\">4166</a></li></ul></nav></header><template shadowrootmode=\"open\"><slot name=\"s4166\"></slot></template></article>",
			"<q data-m4166=\"&#xD83D;&#xDE12;&#xFD00;&amp;&lt;&gt;&quot;&apos;\" data-n4166=\"\u{05b0}\u{2b40}\u{1f624}\">4166</q>",
			"<textarea rows=\"4\" cols=\"40\" maxlength=\"200\" wrap=\"soft\">raw4166</textarea>",
			"<svg><defs><mask id=\"m4166\"><rect x=\"0\" y=\"0\" width=\"20\" height=\"20\" fill=\"white\"/></mask></defs></svg>",
			"<script>const r4166=\"</script><style></style>\";</script><style>q{content:\"</style>\"}</style>",
			"<meter min=\"0\" max=\"100\" low=\"20\" high=\"80\" value=\"66\"></meter><title>t4166</title>",
			"<textarea rows=\"open&#x4166",
			"</mask",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4172_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4172_4172;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><aside><details><summary>w4172</summary><template shadowrootmode=\"closed\"><slot name=\"s4172\"></slot></template></details></aside></main>",
			"<abbr data-m4172=\"&#xD83D;&#xDE09;&#xFE00;&amp;&lt;&gt;&quot;&apos;\" data-n4172=\"\u{05c0}\u{2b50}\u{1f62e}\">4172</abbr>",
			"<input type=\"color\" value=\"#4172ff\" list=\"colors4172\"/>",
			"<svg><g transform=\"rotate(45)\"><polygon points=\"5,0 10,10 0,10\" fill=\"purple\"/></g></svg>",
			"<script>const r4172=\"</script><style></style>\";</script><style>abbr{content:\"</style>\"}</style>",
			"<figure><img src=\"//cdn4172.example/i.webp\" decoding=\"async\" loading=\"eager\"/><figcaption>fc</figcaption></figure><title>t4172</title>",
			"<input type=\"color\" list=\"open&#x4172",
			"</details",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4178_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4178_4178;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<article><header><nav><a>w4178</a></nav></header><template shadowrootmode=\"open\"><slot name=\"s4178\"></slot></template></article>",
			"<code data-m4178=\"&#xD83D;&#xDE1C;&#xFF00;&amp;&lt;&gt;&quot;&apos;\" data-n4178=\"\u{05d0}\u{2b60}\u{1f63a}\">4178</code>",
			"<search><form role=\"search\"><input type=\"search\" value=\"w4178\"/></form></search>",
			"<svg><g opacity=\"0.5\"><ellipse cx=\"10\" cy=\"10\" rx=\"8\" ry=\"4\"/></g></svg>",
			"<script>const r4178=\"</script><style></style>\";</script><style>code{content:\"</style>\"}</style>",
			"<dialog open><button>close</button></dialog><title>t4178</title>",
			"<input type=\"search\" value=\"open&#x4178",
			"</dialog",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4184_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u32 = 0x4184_4184;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let fragments = [
			"<main><header><hgroup><h1>w4184</h1></hgroup><template shadowrootmode=\"closed\"><slot name=\"s4184\"></slot></template></header></main>",
			"<samp data-m4184=\"&#xD83D;&#xDE00;&#xE010;&amp;&lt;&gt;&quot;&apos;\" data-n4184=\"\u{05e0}\u{2b70}\u{1f642}\">4184</samp>",
			"<form method=\"get\" action=\"/s4184\"><input type=\"number\" min=\"0\" max=\"99\" step=\"1\"/></form>",
			"<svg><g fill=\"none\" stroke=\"blue\"><polyline points=\"0,0 5,10 10,0\"/></g></svg>",
			"<script>const r4184=\"</script><textarea></textarea>\";</script><style>samp{content:\"</style>\"}</style>",
			"<iframe srcdoc=\"<b>w4184</b>\" loading=\"lazy\"></iframe><title>t4184</title>",
			"<input type=\"number\" min=\"open&#x4184",
			"</hgroup",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let count = 2 + ((next() as usize) % 4);
			let mut doc = String::new();
			for _ in 0..count {
				doc.push_str(fragments[(next() as usize) % fragments.len()]);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4190_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4190_4190;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"a\" data-x='1' hidden>",
			"</div>",
			"<script>var x='</scr'+'ipt>';if(a<b&&c>d){}</script>",
			"<style>.a>div::before{content:\"</style>\";color:#fff}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&unknown;</textarea>",
			"<!-- comment --!> -- >",
			"<svg><foreignObject><p>hi</p></foreignObject></svg>",
			"<template shadowrootmode=open><span>t</span></template>",
			"<table border=0><tr><td>x</td></tr></table>",
			"<p unquoted=foo/bar==baz boolean>",
			"&#0;&#x0;&#xDC00;&#x110000;&copy;&notarealentity;",
			"<![CDATA[raw<tag>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"text\" value=\"&quot;a&apos;b&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4196_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4196_4196;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4196\" data-k='v' disabled>",
			"</div>",
			"<script>var s='</scr'+'ipt>';for(var i=0;i<3;i++){}</script>",
			"<style>.w4196>span::after{content:\"</style>\";opacity:.5}</style>",
			"<textarea>&lt;&gt;&#xD800;&#x10FFFF;&amp;&nope;</textarea>",
			"<!-- c4196 --!> -- >",
			"<svg><foreignObject><p>4196</p></foreignObject></svg>",
			"<template shadowrootmode=open><b>x</b></template>",
			"<table cellpadding=1><tr><td>y</td></tr></table>",
			"<p unquoted=a/b==c flag>",
			"&#0;&#x0;&#xDC00;&#x110000;&reg;&missing;",
			"<![CDATA[raw<4196>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"text\" value=\"&quot;u&apos;v&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4202_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4202_4202;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4202\" data-m='n' readonly>",
			"</div>",
			"<script>var t='</scr'+'ipt>';while(0){break;}</script>",
			"<style>.w4202>p::first-line{content:\"</style>\";z-index:2}</style>",
			"<textarea>&lt;&quot;&#xD800;&#x10FFFF;&amp;&badent;</textarea>",
			"<!-- c4202 --!> -- >",
			"<svg><foreignObject><span>4202</span></foreignObject></svg>",
			"<template shadowrootmode=closed><i>z</i></template>",
			"<table cellspacing=0><tr><th>h</th></tr></table>",
			"<p unquoted=p/q==r empty>",
			"&#0;&#x0;&#xDC00;&#x110000;&trade;&undef;",
			"<![CDATA[raw<4202>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"email\" value=\"&quot;x&apos;y&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4208_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4208_4208;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4208\" data-t='u' checked>",
			"</div>",
			"<script>var q='</scr'+'ipt>';do{}while(0);</script>",
			"<style>.w4208>b::before{content:\"</style>\";display:block}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&gt;&fake;</textarea>",
			"<!-- c4208 --!> -- >",
			"<svg><foreignObject><div>4208</div></foreignObject></svg>",
			"<template shadowrootmode=open><em>q</em></template>",
			"<table border=1><tbody><tr><td>v</td></tr></tbody></table>",
			"<p unquoted=m/n==o noval>",
			"&#0;&#x0;&#xDC00;&#x110000;&euro;&unknown;",
			"<![CDATA[raw<4208>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"search\" value=\"&quot;m&apos;n&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4214_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4214_4214;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4214\" data-p='q' selected>",
			"</div>",
			"<script>var w='</scr'+'ipt>';switch(1){case 1:break;}</script>",
			"<style>.w4214>i::after{content:\"</style>\";margin:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&none;</textarea>",
			"<!-- c4214 --!> -- >",
			"<svg><foreignObject><section>4214</section></foreignObject></svg>",
			"<template shadowrootmode=open><small>p</small></template>",
			"<table frame=void><thead><tr><th>k</th></tr></thead></table>",
			"<p unquoted=r/s==t inert>",
			"&#0;&#x0;&#xDC00;&#x110000;&pound;&bogus;",
			"<![CDATA[raw<4214>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"url\" value=\"&quot;r&apos;s&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4220_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4220_4220;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4220\" data-z='w' autofocus>",
			"</div>",
			"<script>var e='</scr'+'ipt>';try{throw 0}catch(x){}</script>",
			"<style>.w4220>u::before{content:\"</style>\";top:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&copy;&miss;</textarea>",
			"<!-- c4220 --!> -- >",
			"<svg><foreignObject><article>4220</article></foreignObject></svg>",
			"<template shadowrootmode=closed><strong>z</strong></template>",
			"<table rules=all><tfoot><tr><td>f</td></tr></tfoot></table>",
			"<p unquoted=w/x==y open>",
			"&#0;&#x0;&#xDC00;&#x110000;&yen;&invalid;",
			"<![CDATA[raw<4220>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"tel\" value=\"&quot;t&apos;u&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4226_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4226_4226;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4226\" data-a='b' multiple>",
			"</div>",
			"<script>var v='</scr'+'ipt>';for(let x of [1,2]){}</script>",
			"<style>.w4226>em::after{content:\"</style>\";left:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&lt;&skip;</textarea>",
			"<!-- c4226 --!> -- >",
			"<svg><foreignObject><header>4226</header></foreignObject></svg>",
			"<template shadowrootmode=open><code>c</code></template>",
			"<table align=left><caption>t</caption></table>",
			"<p unquoted=c/d==e async>",
			"&#0;&#x0;&#xDC00;&#x110000;&sect;&bad;",
			"<![CDATA[raw<4226>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"date\" value=\"&quot;d&apos;e&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4232_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4232_4232;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4232\" data-c='d' defer>",
			"</div>",
			"<script>var f='</scr'+'ipt>';function g(){return 1;}</script>",
			"<style>.w4232>q::before{content:\"</style>\";right:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&err;</textarea>",
			"<!-- c4232 --!> -- >",
			"<svg><foreignObject><footer>4232</footer></foreignObject></svg>",
			"<template shadowrootmode=closed><mark>m</mark></template>",
			"<table summary=s><tr><td colspan=2>d</td></tr></table>",
			"<p unquoted=e/f==g novalidate>",
			"&#0;&#x0;&#xDC00;&#x110000;&cent;&missing;",
			"<![CDATA[raw<4232>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"time\" value=\"&quot;g&apos;h&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4238_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4238_4238;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4238\" data-e='f' required>",
			"</div>",
			"<script>var h='</scr'+'ipt>';class A{m(){}}</script>",
			"<style>.w4238>s::after{content:\"</style>\";bottom:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&drop;</textarea>",
			"<!-- c4238 --!> -- >",
			"<svg><foreignObject><main>4238</main></foreignObject></svg>",
			"<template shadowrootmode=open><sub >s</sub></template>",
			"<table bgcolor=#eee><tr><td rowspan=2>r</td></tr></table>",
			"<p unquoted=g/h==i nomodule>",
			"&#0;&#x0;&#xDC00;&#x110000;&deg;&void;",
			"<![CDATA[raw<4238>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"color\" value=\"&quot;i&apos;j&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4244_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4244_4244;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4244\" data-g='h' allowfullscreen>",
			"</div>",
			"<script>var j='</scr'+'ipt>';const k=()=>4244;</script>",
			"<style>.w4244>a::before{content:\"</style>\";gap:4px}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&nbsp;&zero;</textarea>",
			"<!-- c4244 --!> -- >",
			"<svg><foreignObject><aside>4244</aside></foreignObject></svg>",
			"<template shadowrootmode=closed><sup>2</sup></template>",
			"<table border=0><tr><td nowrap>n</td></tr></table>",
			"<p unquoted=i/j==k reversed>",
			"&#0;&#x0;&#xDC00;&#x110000;&plusmn;&nope;",
			"<![CDATA[raw<4244>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"range\" value=\"&quot;k&apos;l&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4250_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4250_4250;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4250\" data-i='j' itemscope>",
			"</div>",
			"<script>var l='</scr'+'ipt>';let m=a?.b??0;</script>",
			"<style>.w4250>b::after{content:\"</style>\";flex:1}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&gt;&bad50;</textarea>",
			"<!-- c4250 --!> -- >",
			"<svg><foreignObject><nav>4250</nav></foreignObject></svg>",
			"<template shadowrootmode=open><kbd>k</kbd></template>",
			"<table cellpadding=2><tr><td align=right>r</td></tr></table>",
			"<p unquoted=k/l==m ismap>",
			"&#0;&#x0;&#xDC00;&#x110000;&times;&err50;",
			"<![CDATA[raw<4250>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"month\" value=\"&quot;m&apos;n&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4256_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4256_4256;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4256\" data-k='l' spellcheck=false>",
			"</div>",
			"<script>var n='</scr'+'ipt>';const o={...{a:1}};</script>",
			"<style>.w4256>h2::before{content:\"</style>\";order:2}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad56;</textarea>",
			"<!-- c4256 --!> -- >",
			"<svg><foreignObject><figure>4256</figure></foreignObject></svg>",
			"<template shadowrootmode=closed><samp>s</samp></template>",
			"<table cellspacing=1><tr><td valign=top>t</td></tr></table>",
			"<p unquoted=m/n==o formnovalidate>",
			"&#0;&#x0;&#xDC00;&#x110000;&divide;&err56;",
			"<![CDATA[raw<4256>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"week\" value=\"&quot;o&apos;p&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4262_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4262_4262;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4262\" data-m='n' translate=no>",
			"</div>",
			"<script>var p='</scr'+'ipt>';const q=[1,...[2,3]];</script>",
			"<style>.w4262>h3::after{content:\"</style>\";grow:1}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&bad62;</textarea>",
			"<!-- c4262 --!> -- >",
			"<svg><foreignObject><details>4262</details></foreignObject></svg>",
			"<template shadowrootmode=open><var>v</var></template>",
			"<table cellpadding=0><tr><td nowrap>w</td></tr></table>",
			"<p unquoted=o/p==q formtarget=_blank>",
			"&#0;&#x0;&#xDC00;&#x110000;&micro;&err62;",
			"<![CDATA[raw<4262>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"datetime-local\" value=\"&quot;q&apos;r&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4268_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4268_4268;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4268\" data-o='p' contenteditable=true>",
			"</div>",
			"<script>var r='</scr'+'ipt>';const s=typeof globalThis;</script>",
			"<style>.w4268>h4::before{content:\"</style>\";shrink:0}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&nbsp;&bad68;</textarea>",
			"<!-- c4268 --!> -- >",
			"<svg><foreignObject><summary>4268</summary></foreignObject></svg>",
			"<template shadowrootmode=closed><output>o</output></template>",
			"<table border=2><tr><td colspan=3>c</td></tr></table>",
			"<p unquoted=q/r==s novalidate>",
			"&#0;&#x0;&#xDC00;&#x110000;&para;&err68;",
			"<![CDATA[raw<4268>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"number\" value=\"&quot;s&apos;t&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4274_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4274_4274;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4274\" data-q='r' draggable=true>",
			"</div>",
			"<script>var t='</scr'+'ipt>';const u=Object.hasOwn({},'a');</script>",
			"<style>.w4274>h5::after{content:\"</style>\";basis:auto}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&gt;&bad74;</textarea>",
			"<!-- c4274 --!> -- >",
			"<svg><foreignObject><dialog>4274</dialog></foreignObject></svg>",
			"<template shadowrootmode=open><meter value=0.5>m</meter></template>",
			"<table cellspacing=2><tr><td rowspan=3>r</td></tr></table>",
			"<p unquoted=s/t==u controls>",
			"&#0;&#x0;&#xDC00;&#x110000;&middot;&err74;",
			"<![CDATA[raw<4274>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"password\" value=\"&quot;u&apos;v&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4280_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4280_4280;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4280\" data-s='t' hidden>",
			"</div>",
			"<script>var v='</scr'+'ipt>';const w=Array.isArray([]);</script>",
			"<style>.w4280>h6::before{content:\"</style>\";wrap:wrap}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad80;</textarea>",
			"<!-- c4280 --!> -- >",
			"<svg><foreignObject><progress value=1 max=2>p</progress></foreignObject></svg>",
			"<template shadowrootmode=closed><wbr/></template>",
			"<table cellpadding=1><tr><td align=center>a</td></tr></table>",
			"<p unquoted=u/v==w muted>",
			"&#0;&#x0;&#xDC00;&#x110000;&cedil;&err80;",
			"<![CDATA[raw<4280>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"radio\" value=\"&quot;w&apos;x&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4286_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4286_4286;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4286\" data-u='v' inert>",
			"</div>",
			"<script>var x='</scr'+'ipt>';const y=Number.isNaN(NaN);</script>",
			"<style>.w4286>p::marker{content:\"</style>\";clip:auto}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&bad86;</textarea>",
			"<!-- c4286 --!> -- >",
			"<svg><foreignObject><picture><source/></picture></foreignObject></svg>",
			"<template shadowrootmode=open><bdi>b</bdi></template>",
			"<table cellspacing=0><tr><td valign=middle>m</td></tr></table>",
			"<p unquoted=w/x==y loop>",
			"&#0;&#x0;&#xDC00;&#x110000;&iquest;&err86;",
			"<![CDATA[raw<4286>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"checkbox\" value=\"&quot;y&apos;z&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4292_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4292_4292;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4292\" data-w='x' tabindex=-1>",
			"</div>",
			"<script>var z='</scr'+'ipt>';const a=Map.groupBy([],x=>x);</script>",
			"<style>.w4292>div::before{content:\"</style>\";isolation:isolate}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad92;</textarea>",
			"<!-- c4292 --!> -- >",
			"<svg><foreignObject><canvas width=2>c</canvas></foreignObject></svg>",
			"<template shadowrootmode=closed><ruby>r<rt>t</rt></ruby></template>",
			"<table cellpadding=0><tr><td align=left>l</td></tr></table>",
			"<p unquoted=x/y==z playsinline>",
			"&#0;&#x0;&#xDC00;&#x110000;&laquo;&err92;",
			"<![CDATA[raw<4292>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"submit\" value=\"&quot;a&apos;b&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4298_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4298_4298;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4298\" data-y='z' translate=yes>",
			"</div>",
			"<script>var b='</scr'+'ipt>';const c=new Set([1,2]).size;</script>",
			"<style>.w4298>span::after{content:\"</style>\";contain:layout}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&bad98;</textarea>",
			"<!-- c4298 --!> -- >",
			"<svg><foreignObject><audio controls></audio></foreignObject></svg>",
			"<template shadowrootmode=open><bdo dir=rtl>r</bdo></template>",
			"<table cellspacing=1><tr><td valign=bottom>b</td></tr></table>",
			"<p unquoted=y/z==a autoplay>",
			"&#0;&#x0;&#xDC00;&#x110000;&raquo;&err98;",
			"<![CDATA[raw<4298>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"reset\" value=\"&quot;b&apos;c&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4304_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4304_4304;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4304\" data-a='b' loading=lazy>",
			"</div>",
			"<script>var d='</scr'+'ipt>';const e=Math.sqrt(9);</script>",
			"<style>.w4304>p::before{content:\"</style>\";aspect-ratio:1/1}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad04;</textarea>",
			"<!-- c4304 --!> -- >",
			"<svg><foreignObject><video muted></video></foreignObject></svg>",
			"<template shadowrootmode=closed><cite>c</cite></template>",
			"<table cellpadding=2><tr><td valign=top>t</td></tr></table>",
			"<p unquoted=a/b==c decoding=async>",
			"&#0;&#x0;&#xDC00;&#x110000;&frac12;&err04;",
			"<![CDATA[raw<4304>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"image\" value=\"&quot;d&apos;e&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4310_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4310_4310;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4310\" data-c='d' enterkeyhint=send>",
			"</div>",
			"<script>var f='</scr'+'ipt>';const g=Object.freeze([]);</script>",
			"<style>.w4310>a::after{content:\"</style>\";overscroll-behavior:none}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&bad10;</textarea>",
			"<!-- c4310 --!> -- >",
			"<svg><foreignObject><track kind=captions/></foreignObject></svg>",
			"<template shadowrootmode=open><data value=1>d</data></template>",
			"<table cellpadding=1><tr><td valign=middle>m</td></tr></table>",
			"<p unquoted=c/d==e crossorigin=anonymous>",
			"&#0;&#x0;&#xDC00;&#x110000;&frac14;&err10;",
			"<![CDATA[raw<4310>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"button\" value=\"&quot;f&apos;g&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4316_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4316_4316;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4316\" data-e='f' inputmode=numeric>",
			"</div>",
			"<script>var h='</scr'+'ipt>';const i=new Uint8Array(0);</script>",
			"<style>.w4316>b::before{content:\"</style>\";scroll-behavior:smooth}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad16;</textarea>",
			"<!-- c4316 --!> -- >",
			"<svg><foreignObject><embed type=text/plain/></foreignObject></svg>",
			"<template shadowrootmode=closed><time datetime=2027>t</time></template>",
			"<table cellpadding=0><tr><td align=justify>j</td></tr></table>",
			"<p unquoted=e/f==g referrerpolicy=no-referrer>",
			"&#0;&#x0;&#xDC00;&#x110000;&frac34;&err16;",
			"<![CDATA[raw<4316>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"file\" value=\"&quot;h&apos;i&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4322_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4322_4322;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4322\" data-g='h' autocomplete=off>",
			"</div>",
			"<script>var j='</scr'+'ipt>';const k=0|0;</script>",
			"<style>.w4322>i::before{content:\"</style>\";tab-size:4}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&quot;&bad22;</textarea>",
			"<!-- c4322 --!> -- >",
			"<svg><foreignObject><object data=x></object></foreignObject></svg>",
			"<template shadowrootmode=open><q cite=u>q</q></template>",
			"<table cellpadding=1><tr><td align=right>r</td></tr></table>",
			"<p unquoted=g/h==i autofocus>",
			"&#0;&#x0;&#xDC00;&#x110000;&sup1;&err22;",
			"<![CDATA[raw<4322>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"hidden\" value=\"&quot;j&apos;k&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4328_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4328_4328;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4328\" data-i='j' hidden>",
			"</div>",
			"<script>var l='</scr'+'ipt>';const m=new Map().size;</script>",
			"<style>.w4328>u::after{content:\"</style>\";word-break:break-word}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&apos;&bad28;</textarea>",
			"<!-- c4328 --!> -- >",
			"<svg><foreignObject><slot name=s></slot></foreignObject></svg>",
			"<template shadowrootmode=closed><s >s</s></template>",
			"<table cellpadding=2><tr><td valign=top>t</td></tr></table>",
			"<p unquoted=i/j==k required>",
			"&#0;&#x0;&#xDC00;&#x110000;&sup2;&err28;",
			"<![CDATA[raw<4328>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"color\" value=\"&quot;l&apos;m&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[test]
	fn html_wave4334_dom_ops_attr_deep_surrogate_rawtext_trunc_fuzz() {
		let mut state: u64 = 0x4334_4334;
		let mut next_u64 = || {
			state = state
				.wrapping_mul(6364136223846793005)
				.wrapping_add(1442695040888963407);
			state
		};
		let frags = [
			"<div id=\"w4334\" data-k='l' role=region>",
			"</div>",
			"<script>var n='</scr'+'ipt>';const o=Object.hasOwn({},'k');</script>",
			"<style>.w4334>i::before{content:\"</style>\";hyphens:auto}</style>",
			"<textarea>&lt;&amp;&#xD800;&#x10FFFF;&gt;&bad34;</textarea>",
			"<!-- c4334 --!> -- >",
			"<svg><foreignObject><template></template></foreignObject></svg>",
			"<template shadowrootmode=closed><u >u</u></template>",
			"<table cellpadding=0><tr><td valign=bottom>b</td></tr></table>",
			"<p unquoted=k/l==m disabled>",
			"&#0;&#x0;&#xDC00;&#x110000;&sup3;&err34;",
			"<![CDATA[raw<4334>]]>",
			"<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">",
			"<input type=\"email\" value=\"&quot;n&apos;o&quot;\"/>",
		];
		let mut out = Vec::new();
		for i in 0..200 {
			let mut doc = String::new();
			let count = 1 + (next_u64() as usize % 8);
			for _ in 0..count {
				doc.push_str(frags[next_u64() as usize % frags.len()]);
			}
			if (next_u64() & 3) == 0 && !doc.is_empty() {
				let cut = next_u64() as usize % doc.len();
				let mut end = cut;
				while end > 0 && !doc.is_char_boundary(end) {
					end -= 1;
				}
				doc.truncate(end);
			}
			html::tokenize_html_into(&doc, &mut out);
			assert!(out.len() >= 4, "invalid token buffer len on iter {i}");
			let _ = read_u32(&out, 0);
		}
	}

	#[cfg(target_arch = "wasm32")]
	#[test]
	fn clear_out_shrinks_oversized_buffer() {
		let big = vec![0x41u8; 300 * 1024];
		super::OUT_BUF.with(|b| *b.borrow_mut() = big);
		assert_eq!(super::out_len(), 300 * 1024);
		super::clear_out();
		assert_eq!(super::out_len(), 0);
		super::OUT_BUF.with(|b| {
			assert!(b.borrow().capacity() <= super::MAX_RETAINED_OUT_CAP);
		});
	}
}
