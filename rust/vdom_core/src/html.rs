//! Fast zero-dependency HTML5 tokenizer producing a flat binary token stream.
//!
//! Binary layout (little-endian):
//! - Header: 4 bytes `u32` token_count
//! - Repeated token records:
//!   - `1 byte` kind:
//!     - `1` = StartTag: `u16 name_len`, `name_bytes`, `u8 self_closing (0|1)`,
//!       `u16 attr_count`, then `attr_count` pairs of
//!       (`u16 key_len`, `key_bytes`, `u32 val_len`, `val_bytes`)
//!     - `2` = EndTag: `u16 name_len`, `name_bytes`
//!     - `3` = Text: `u32 text_len`, `text_bytes`
//!     - `4` = Comment: `u32 text_len`, `text_bytes`
//!     - `5` = Doctype: `u16 name_len`, `name_bytes`

pub const TOK_START_TAG: u8 = 1;
pub const TOK_END_TAG: u8 = 2;
pub const TOK_TEXT: u8 = 3;
pub const TOK_COMMENT: u8 = 4;
pub const TOK_DOCTYPE: u8 = 5;

#[inline]
fn is_ws(b: u8) -> bool {
	matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

#[inline]
fn is_tag_name_start(b: u8) -> bool {
	b.is_ascii_alphabetic()
}

#[inline]
fn is_tag_name_char(b: u8) -> bool {
	b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.')
}

#[inline]
fn is_rawtext_tag(lower_name: &[u8]) -> bool {
	matches!(lower_name, b"script" | b"style" | b"textarea" | b"title")
}

#[inline]
fn push_u16(out: &mut Vec<u8>, v: u16) {
	out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_u32(out: &mut Vec<u8>, v: u32) {
	out.extend_from_slice(&v.to_le_bytes());
}

fn find_rawtext_end(bytes: &[u8], start: usize, tag_lower: &[u8]) -> Option<(usize, usize)> {
	let n = bytes.len();
	let tlen = tag_lower.len();
	let mut i = start;
	while i + 2 + tlen < n + 1 {
		if bytes[i] == b'<' && i + 1 < n && bytes[i + 1] == b'/' {
			let name_start = i + 2;
			if name_start + tlen <= n {
				let mut matched = true;
				for k in 0..tlen {
					if bytes[name_start + k].to_ascii_lowercase() != tag_lower[k] {
						matched = false;
						break;
					}
				}
				if matched {
					let after = name_start + tlen;
					if after < n && (bytes[after] == b'>' || bytes[after] == b'/' || is_ws(bytes[after])) {
						let mut j = after;
						while j < n && bytes[j] != b'>' {
							j += 1;
						}
						if j < n {
							return Some((i, j + 1));
						}
					}
				}
			}
		}
		i += 1;
	}
	None
}

/// Tokenizes UTF-8 HTML bytes into the flat binary token format documented above.
pub fn tokenize_html(input: &str) -> Vec<u8> {
	let bytes = input.as_bytes();
	let n = bytes.len();
	let mut out = Vec::with_capacity(bytes.len() + 64);
	// Reserve 4 bytes for token_count header.
	out.extend_from_slice(&0u32.to_le_bytes());
	let mut token_count = 0u32;

	let mut i = 0usize;
	let mut text_start = 0usize;
	let mut attrs: Vec<(usize, usize, usize, usize)> = Vec::new();
	let mut lower_name: Vec<u8> = Vec::new();
	// Tracks active namespace integration scopes: 1 = <svg>, 2 = <foreignObject>.
	let mut ns_scopes: Vec<u8> = Vec::new();

	let flush_text = |out: &mut Vec<u8>, count: &mut u32, start: usize, end: usize| {
		if end > start {
			out.push(TOK_TEXT);
			push_u32(out, (end - start) as u32);
			out.extend_from_slice(&bytes[start..end]);
			*count = count.saturating_add(1);
		}
	};

	while i < n {
		if bytes[i] != b'<' {
			i += 1;
			continue;
		}

		// Comment: <!-- ... -->
		if bytes[i..].starts_with(b"<!--") {
			flush_text(&mut out, &mut token_count, text_start, i);
			let content_start = i + 4;
			if let Some(rel) = find_subslice(&bytes[content_start..], b"-->") {
				let content_end = content_start + rel;
				out.push(TOK_COMMENT);
				push_u32(&mut out, (content_end - content_start) as u32);
				out.extend_from_slice(&bytes[content_start..content_end]);
				token_count = token_count.saturating_add(1);
				i = content_end + 3;
			} else {
				out.push(TOK_COMMENT);
				push_u32(&mut out, (n - content_start) as u32);
				out.extend_from_slice(&bytes[content_start..n]);
				token_count = token_count.saturating_add(1);
				i = n;
			}
			text_start = i;
			continue;
		}

		// Doctype: <!DOCTYPE ...>
		if i + 9 <= n && bytes[i + 1] == b'!' && bytes[i + 2..i + 9].eq_ignore_ascii_case(b"doctype") {
			flush_text(&mut out, &mut token_count, text_start, i);
			let mut p = i + 9;
			while p < n && is_ws(bytes[p]) {
				p += 1;
			}
			let name_start = p;
			while p < n && !is_ws(bytes[p]) && bytes[p] != b'>' {
				p += 1;
			}
			let name_end = p;
			while p < n && bytes[p] != b'>' {
				p += 1;
			}
			let name_len = (name_end - name_start).min(u16::MAX as usize);
			out.push(TOK_DOCTYPE);
			push_u16(&mut out, name_len as u16);
			for &b in &bytes[name_start..name_start + name_len] {
				out.push(b.to_ascii_lowercase());
			}
			token_count = token_count.saturating_add(1);
			i = if p < n { p + 1 } else { n };
			text_start = i;
			continue;
		}

		// Bogus comment: <?...>
		// Per HTML5 §13.2.5.43 (bogus comment state), `<?...>` produces a
		// Comment token whose data includes the leading `?`. Lit's ChildPart
		// template marker relies on `<?lit$...$>`.
		if i + 1 < n && bytes[i + 1] == b'?' {
			flush_text(&mut out, &mut token_count, text_start, i);
			let content_start = i + 1;
			let mut p = i + 2;
			while p < n && bytes[p] != b'>' {
				p += 1;
			}
			let content_end = p;
			out.push(TOK_COMMENT);
			push_u32(&mut out, (content_end - content_start) as u32);
			out.extend_from_slice(&bytes[content_start..content_end]);
			token_count = token_count.saturating_add(1);
			i = if p < n { p + 1 } else { n };
			text_start = i;
			continue;
		}

		// Other <!...> declarations: skip to '>'.
		if i + 1 < n && bytes[i + 1] == b'!' {
			flush_text(&mut out, &mut token_count, text_start, i);
			let mut p = i + 2;
			while p < n && bytes[p] != b'>' {
				p += 1;
			}
			i = if p < n { p + 1 } else { n };
			text_start = i;
			continue;
		}

		// End tag: </name ...>
		if i + 2 < n && bytes[i + 1] == b'/' && is_tag_name_start(bytes[i + 2]) {
			let name_start = i + 2;
			let mut p = name_start;
			while p < n && is_tag_name_char(bytes[p]) {
				p += 1;
			}
			let name_end = p;
			while p < n && bytes[p] != b'>' {
				p += 1;
			}
			if p >= n {
				// Unclosed end tag: treat as text without flushing prior text twice.
				i = n;
				continue;
			}
			flush_text(&mut out, &mut token_count, text_start, i);
			let name_len = (name_end - name_start).min(u16::MAX as usize);
			lower_name.clear();
			lower_name.extend(
				bytes[name_start..name_start + name_len]
					.iter()
					.map(|b| b.to_ascii_lowercase()),
			);
			if !ns_scopes.is_empty() {
				if lower_name.as_slice() == b"svg" {
					if let Some(pos) = ns_scopes.iter().rposition(|&s| s == 1) {
						ns_scopes.truncate(pos);
					}
				} else if lower_name.as_slice() == b"foreignobject" {
					if let Some(pos) = ns_scopes.iter().rposition(|&s| s == 2) {
						ns_scopes.truncate(pos);
					}
				}
			}
			out.push(TOK_END_TAG);
			push_u16(&mut out, name_len as u16);
			out.extend_from_slice(&lower_name[..name_len]);
			token_count = token_count.saturating_add(1);
			i = p + 1;
			text_start = i;
			continue;
		}

		// Start tag: <name ...>
		if i + 1 < n && is_tag_name_start(bytes[i + 1]) {
			let name_start = i + 1;
			let mut p = name_start;
			while p < n && is_tag_name_char(bytes[p]) {
				p += 1;
			}
			let name_end = p;
			attrs.clear();
			let mut self_closing = false;
			let mut closed = false;

			while p < n {
				while p < n && is_ws(bytes[p]) {
					p += 1;
				}
				if p >= n {
					break;
				}
				if bytes[p] == b'>' {
					p += 1;
					closed = true;
					break;
				}
				if bytes[p] == b'/' {
					if p + 1 < n && bytes[p + 1] == b'>' {
						self_closing = true;
						p += 2;
						closed = true;
						break;
					}
					p += 1;
					continue;
				}
				let k_start = p;
				while p < n && !is_ws(bytes[p]) && bytes[p] != b'=' && bytes[p] != b'>' && bytes[p] != b'/' {
					p += 1;
				}
				let k_end = p;
				if k_end == k_start {
					p += 1;
					continue;
				}
				while p < n && is_ws(bytes[p]) {
					p += 1;
				}
				let (v_start, v_end) = if p < n && bytes[p] == b'=' {
					p += 1;
					while p < n && is_ws(bytes[p]) {
						p += 1;
					}
					if p < n && (bytes[p] == b'"' || bytes[p] == b'\'') {
						let quote = bytes[p];
						p += 1;
						let vs = p;
						while p < n && bytes[p] != quote {
							p += 1;
						}
						let ve = p;
						if p < n {
							p += 1;
						}
						(vs, ve)
					} else {
						let vs = p;
						while p < n && !is_ws(bytes[p]) && bytes[p] != b'>' {
							p += 1;
						}
						(vs, p)
					}
				} else {
					(p, p)
				};
				if attrs.len() < u16::MAX as usize {
					attrs.push((k_start, k_end, v_start, v_end));
				}
			}

			if !closed {
				// Unclosed tag at EOF: treat as plain text.
				i = n;
				continue;
			}

			flush_text(&mut out, &mut token_count, text_start, i);

			lower_name.clear();
			lower_name.extend(
				bytes[name_start..name_end]
					.iter()
					.map(|b| b.to_ascii_lowercase()),
			);
			let name_len = lower_name.len().min(u16::MAX as usize);
			out.push(TOK_START_TAG);
			push_u16(&mut out, name_len as u16);
			out.extend_from_slice(&lower_name[..name_len]);
			out.push(if self_closing { 1 } else { 0 });
			push_u16(&mut out, attrs.len() as u16);
			for &(ks, ke, vs, ve) in &attrs {
				let klen = (ke - ks).min(u16::MAX as usize);
				push_u16(&mut out, klen as u16);
				for &b in &bytes[ks..ks + klen] {
					out.push(b.to_ascii_lowercase());
				}
				push_u32(&mut out, (ve - vs) as u32);
				out.extend_from_slice(&bytes[vs..ve]);
			}
			token_count = token_count.saturating_add(1);

			let in_svg = ns_scopes.last().copied() == Some(1);
			if !self_closing {
				if lower_name.as_slice() == b"svg" {
					ns_scopes.push(1);
				} else if in_svg && lower_name.as_slice() == b"foreignobject" {
					ns_scopes.push(2);
				}
			}

			let is_svg_title = in_svg && lower_name.as_slice() == b"title";
			if !self_closing && !is_svg_title && is_rawtext_tag(&lower_name) {
				if let Some((end_tag_start, end_tag_after)) = find_rawtext_end(bytes, p, &lower_name) {
					flush_text(&mut out, &mut token_count, p, end_tag_start);
					out.push(TOK_END_TAG);
					push_u16(&mut out, name_len as u16);
					out.extend_from_slice(&lower_name[..name_len]);
					token_count = token_count.saturating_add(1);
					i = end_tag_after;
				} else {
					flush_text(&mut out, &mut token_count, p, n);
					i = n;
				}
				text_start = i;
				continue;
			}

			i = p;
			text_start = i;
			continue;
		}

		i += 1;
	}

	flush_text(&mut out, &mut token_count, text_start, n);
	out[0..4].copy_from_slice(&token_count.to_le_bytes());
	out
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
	if needle.is_empty() {
		return Some(0);
	}
	haystack.windows(needle.len()).position(|w| w == needle)
}
