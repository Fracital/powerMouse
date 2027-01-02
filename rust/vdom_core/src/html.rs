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

const fn make_tag_name_char_lut() -> [bool; 256] {
	let mut lut = [false; 256];
	let mut b = 0usize;
	while b < 256 {
		let u = b as u8;
		lut[b] = u.is_ascii_alphanumeric() || u == b'-' || u == b'_' || u == b':' || u == b'.';
		b += 1;
	}
	lut
}

const fn make_attr_key_stop_lut() -> [bool; 256] {
	let mut lut = [false; 256];
	let mut b = 0usize;
	while b < 256 {
		let u = b as u8;
		lut[b] = matches!(
			u,
			b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'=' | b'>' | b'/'
		);
		b += 1;
	}
	lut
}

static TAG_NAME_CHAR_LUT: [bool; 256] = make_tag_name_char_lut();
static ATTR_KEY_STOP_LUT: [bool; 256] = make_attr_key_stop_lut();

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
	TAG_NAME_CHAR_LUT[b as usize]
}

#[inline]
fn is_attr_key_stop(b: u8) -> bool {
	ATTR_KEY_STOP_LUT[b as usize]
}

#[inline]
fn is_rawtext_tag(lower_name: &[u8]) -> bool {
	matches!(
		lower_name,
		b"script" | b"style" | b"textarea" | b"title" | b"noembed" | b"noframes" | b"xmp" | b"plaintext"
	)
}

#[inline]
fn push_u16(out: &mut Vec<u8>, v: u16) {
	out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_u32(out: &mut Vec<u8>, v: u32) {
	out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_lower_ascii(out: &mut Vec<u8>, slice: &[u8]) {
	let Some(pos) = slice.iter().position(|b| b.is_ascii_uppercase()) else {
		out.extend_from_slice(slice);
		return;
	};
	out.reserve(slice.len());
	out.extend_from_slice(&slice[..pos]);
	out.extend(slice[pos..].iter().map(|b| b.to_ascii_lowercase()));
}

/// Fast SWAR search for the first occurrence of `needle` in `bytes[start..]`.
#[inline]
fn find_byte(bytes: &[u8], start: usize, needle: u8) -> Option<usize> {
	let slice = &bytes[start..];
	let splat = (needle as u64).wrapping_mul(0x0101_0101_0101_0101u64);
	let mut chunks = slice.chunks_exact(8);
	let mut off = 0usize;
	for chunk in &mut chunks {
		let word = u64::from_le_bytes(chunk.try_into().unwrap());
		let x = word ^ splat;
		let masked = x.wrapping_sub(0x0101_0101_0101_0101u64) & !x & 0x8080_8080_8080_8080u64;
		if masked != 0 {
			return Some(start + off + (masked.trailing_zeros() >> 3) as usize);
		}
		off += 8;
	}
	for &b in chunks.remainder() {
		if b == needle {
			return Some(start + off);
		}
		off += 1;
	}
	None
}

#[inline]
fn is_script_tag(b: &[u8]) -> bool {
	b.len() == 6
		&& (b[0] | 32) == b's'
		&& (b[1] | 32) == b'c'
		&& (b[2] | 32) == b'r'
		&& (b[3] | 32) == b'i'
		&& (b[4] | 32) == b'p'
		&& (b[5] | 32) == b't'
}

#[inline]
fn is_doctype_bytes(b: &[u8]) -> bool {
	b.len() == 7
		&& (b[0] | 32) == b'd'
		&& (b[1] | 32) == b'o'
		&& (b[2] | 32) == b'c'
		&& (b[3] | 32) == b't'
		&& (b[4] | 32) == b'y'
		&& (b[5] | 32) == b'p'
		&& (b[6] | 32) == b'e'
}

/// HTML5 §13.2.5.17-29 script data end tag scan supporting escaped (`<!--`)
/// and double-escaped (`<!-- ... <script> ... </script> ... -->`) states.
fn find_script_end(bytes: &[u8], start: usize) -> Option<(usize, usize)> {
	let n = bytes.len();
	let mut i = start;
	// 0 = script data, 1 = escaped (after <!--), 2 = double-escaped (after <!-- ... <script>)
	let mut state = 0u8;
	let mut cached_lt: Option<usize> = None;
	let mut cached_lt_from: usize = usize::MAX;
	while i < n {
		if state == 0 {
			let lt = find_byte(bytes, i, b'<')?;
			cached_lt = None;
			cached_lt_from = usize::MAX;
			if lt + 4 <= n && &bytes[lt..lt + 4] == b"<!--" {
				state = 1;
				i = lt + 4;
				continue;
			}
			if lt + 8 <= n
				&& bytes[lt + 1] == b'/'
				&& is_script_tag(&bytes[lt + 2..lt + 8])
			{
				let after = lt + 8;
				if after < n
					&& (bytes[after] == b'>' || bytes[after] == b'/' || is_ws(bytes[after]))
				{
					let gt = find_byte(bytes, after, b'>')?;
					return Some((lt, gt + 1));
				}
			}
			i = lt + 1;
		} else {
			// In escaped (1) or double-escaped (2) states, stop at either `<` or `-->`.
			// Reuse the cached `<` offset across `-` hops so dashed runs stay linear.
			let next_lt = if cached_lt_from <= i && cached_lt.is_none_or(|p| p >= i) {
				cached_lt
			} else {
				let found = find_byte(bytes, i, b'<');
				cached_lt = found;
				cached_lt_from = i;
				found
			};
			let next_dash = find_byte(bytes, i, b'-');
			match (next_lt, next_dash) {
				(None, None) => return None,
				(Some(lt), Some(d)) if d < lt => {
					if d + 3 <= n && &bytes[d..d + 3] == b"-->" {
						state = 0;
						i = d + 3;
					} else {
						i = d + 1;
					}
				}
				(None, Some(d)) => {
					if d + 3 <= n && &bytes[d..d + 3] == b"-->" {
						state = 0;
						i = d + 3;
					} else {
						i = d + 1;
					}
				}
				(Some(lt), _) => {
					cached_lt = None;
					cached_lt_from = usize::MAX;
					if state == 1
						&& lt + 7 <= n
						&& is_script_tag(&bytes[lt + 1..lt + 7])
					{
						let after = lt + 7;
						if after < n
							&& (bytes[after] == b'>' || bytes[after] == b'/' || is_ws(bytes[after]))
						{
							state = 2;
							i = after + 1;
							continue;
						}
					}
					if lt + 8 <= n
						&& bytes[lt + 1] == b'/'
						&& is_script_tag(&bytes[lt + 2..lt + 8])
					{
						let after = lt + 8;
						if after < n
							&& (bytes[after] == b'>' || bytes[after] == b'/' || is_ws(bytes[after]))
						{
							if state == 2 {
								state = 1;
								i = after + 1;
								continue;
							}
							let gt = find_byte(bytes, after, b'>')?;
							return Some((lt, gt + 1));
						}
					}
					i = lt + 1;
				}
			}
		}
	}
	None
}

fn find_rawtext_end(bytes: &[u8], start: usize, tag_lower: &[u8]) -> Option<(usize, usize)> {
	if tag_lower == b"plaintext" {
		return None;
	}
	if tag_lower == b"script" {
		return find_script_end(bytes, start);
	}
	let n = bytes.len();
	let tlen = tag_lower.len();
	let mut i = start;
	while let Some(lt) = find_byte(bytes, i, b'<') {
		if lt + 2 + tlen > n {
			break;
		}
		if bytes[lt + 1] == b'/' {
			let name_start = lt + 2;
			let mut matched = true;
			for k in 0..tlen {
				if bytes[name_start + k].to_ascii_lowercase() != tag_lower[k] {
					matched = false;
					break;
				}
			}
			if matched {
				let after = name_start + tlen;
				if after < n && (bytes[after] == b'>' || bytes[after] == b'/' || is_ws(bytes[after]))
				{
					if let Some(gt) = find_byte(bytes, after, b'>') {
						return Some((lt, gt + 1));
					}
					return None;
				}
			}
		}
		i = lt + 1;
	}
	None
}

/// Tokenizes UTF-8 HTML bytes into `out` (cleared first) using the flat binary token format.
pub fn tokenize_html_into(input: &str, out: &mut Vec<u8>) {
	let bytes = input.as_bytes();
	let n = bytes.len();
	out.clear();
	let reserve_hint = n + 64;
	if out.capacity() < reserve_hint {
		out.reserve(reserve_hint - out.len());
	}
	// Reserve 4 bytes for token_count header.
	out.extend_from_slice(&0u32.to_le_bytes());
	let mut token_count = 0u32;

	let mut i = 0usize;
	let mut text_start = 0usize;
	let mut attrs: Vec<(usize, usize, usize, usize)> = Vec::new();
	// Tracks active namespace integration scopes: 1 = <svg>, 2 = <foreignObject>, 3 = <math>.
	let mut ns_scopes: Vec<u8> = Vec::new();
	let mut ns_counts = [0u32; 4];

	let flush_text = |out: &mut Vec<u8>, count: &mut u32, start: usize, end: usize| {
		if end > start {
			out.reserve(5 + (end - start));
			out.push(TOK_TEXT);
			push_u32(out, (end - start) as u32);
			out.extend_from_slice(&bytes[start..end]);
			*count = count.saturating_add(1);
		}
	};

	while let Some(lt) = find_byte(bytes, i, b'<') {
		i = lt;

		// Comment: <!-- ... --> (including HTML5 abrupt closing <!--> and <!--->)
		if i + 4 <= n
			&& bytes[i + 1] == b'!'
			&& bytes[i + 2] == b'-'
			&& bytes[i + 3] == b'-'
		{
			flush_text(out, &mut token_count, text_start, i);
			let content_start = i + 4;
			if content_start < n && bytes[content_start] == b'>' {
				out.reserve(5);
				out.push(TOK_COMMENT);
				push_u32(out, 0);
				token_count = token_count.saturating_add(1);
				i = content_start + 1;
			} else if content_start + 1 < n
				&& bytes[content_start] == b'-'
				&& bytes[content_start + 1] == b'>'
			{
				out.reserve(5);
				out.push(TOK_COMMENT);
				push_u32(out, 0);
				token_count = token_count.saturating_add(1);
				i = content_start + 2;
			} else if let Some((rel, close_len)) = find_comment_end(&bytes[content_start..]) {
				let content_end = content_start + rel;
				out.reserve(5 + (content_end - content_start));
				out.push(TOK_COMMENT);
				push_u32(out, (content_end - content_start) as u32);
				out.extend_from_slice(&bytes[content_start..content_end]);
				token_count = token_count.saturating_add(1);
				i = content_end + close_len;
			} else {
				out.reserve(5 + (n - content_start));
				out.push(TOK_COMMENT);
				push_u32(out, (n - content_start) as u32);
				out.extend_from_slice(&bytes[content_start..n]);
				token_count = token_count.saturating_add(1);
				i = n;
			}
			text_start = i;
			continue;
		}

		// Doctype: <!DOCTYPE ...>
		if i + 9 <= n && bytes[i + 1] == b'!' && is_doctype_bytes(&bytes[i + 2..i + 9])
		{
			flush_text(out, &mut token_count, text_start, i);
			let mut p = i + 9;
			while p < n && is_ws(bytes[p]) {
				p += 1;
			}
			let name_start = p;
			while p < n && !is_ws(bytes[p]) && bytes[p] != b'>' {
				p += 1;
			}
			let name_end = p;
			let gt = find_byte(bytes, p, b'>');
			let name_len = (name_end - name_start).min(u16::MAX as usize);
			out.push(TOK_DOCTYPE);
			push_u16(out, name_len as u16);
			push_lower_ascii(out, &bytes[name_start..name_start + name_len]);
			token_count = token_count.saturating_add(1);
			i = match gt {
				Some(pos) => pos + 1,
				None => n,
			};
			text_start = i;
			continue;
		}

		// Bogus comment: <?...>
		// Per HTML5 §13.2.5.43 (bogus comment state), `<?...>` produces a
		// Comment token whose data includes the leading `?`. Lit's ChildPart
		// template marker relies on `<?lit$...$>`.
		if i + 1 < n && bytes[i + 1] == b'?' {
			flush_text(out, &mut token_count, text_start, i);
			let content_start = i + 1;
			let gt = find_byte(bytes, i + 2, b'>');
			let content_end = gt.unwrap_or(n);
			out.reserve(5 + (content_end - content_start));
			out.push(TOK_COMMENT);
			push_u32(out, (content_end - content_start) as u32);
			out.extend_from_slice(&bytes[content_start..content_end]);
			token_count = token_count.saturating_add(1);
			i = match gt {
				Some(pos) => pos + 1,
				None => n,
			};
			text_start = i;
			continue;
		}

		// Foreign-content CDATA section inside <svg> or <math>: <![CDATA[ ... ]]>
		if i + 9 <= n
			&& matches!(ns_scopes.last().copied(), Some(1) | Some(3))
			&& bytes[i + 1] == b'!'
			&& bytes[i + 2..i + 9] == *b"[CDATA["
		{
			flush_text(out, &mut token_count, text_start, i);
			let content_start = i + 9;
			if let Some(rel) = find_subslice(&bytes[content_start..], b"]]>") {
				let content_end = content_start + rel;
				flush_text(out, &mut token_count, content_start, content_end);
				i = content_end + 3;
			} else {
				flush_text(out, &mut token_count, content_start, n);
				i = n;
			}
			text_start = i;
			continue;
		}

		// Other <!...> declarations: skip to '>'.
		if i + 1 < n && bytes[i + 1] == b'!' {
			flush_text(out, &mut token_count, text_start, i);
			i = match find_byte(bytes, i + 2, b'>') {
				Some(pos) => pos + 1,
				None => n,
			};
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
			let Some(gt) = find_byte(bytes, p, b'>') else {
				// Unclosed end tag: treat as text without flushing prior text twice.
				i = n;
				continue;
			};
			flush_text(out, &mut token_count, text_start, i);
			let name_len = (name_end - name_start).min(u16::MAX as usize);
			out.push(TOK_END_TAG);
			push_u16(out, name_len as u16);
			let lower_start = out.len();
			push_lower_ascii(out, &bytes[name_start..name_start + name_len]);
			if !ns_scopes.is_empty() {
				let lname = &out[lower_start..lower_start + name_len];
				let target = if lname == b"svg" {
					1
				} else if lname == b"foreignobject" {
					2
				} else if lname == b"math" {
					3
				} else {
					0
				};
				if target != 0 && ns_counts[target as usize] > 0 {
					if let Some(pos) = ns_scopes.iter().rposition(|&s| s == target) {
						for &s in &ns_scopes[pos..] {
							ns_counts[s as usize] -= 1;
						}
						ns_scopes.truncate(pos);
					}
				}
			}
			token_count = token_count.saturating_add(1);
			i = gt + 1;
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
				while p < n && !is_attr_key_stop(bytes[p]) {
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
						let ve = match find_byte(bytes, p, quote) {
							Some(qpos) => {
								p = qpos + 1;
								qpos
							}
							None => {
								p = n;
								n
							}
						};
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

			flush_text(out, &mut token_count, text_start, i);

			let name_len = (name_end - name_start).min(u16::MAX as usize);
			out.reserve(6 + name_len + attrs.len() * 8);
			out.push(TOK_START_TAG);
			push_u16(out, name_len as u16);
			let lower_start = out.len();
			push_lower_ascii(out, &bytes[name_start..name_start + name_len]);
			out.push(if self_closing { 1 } else { 0 });
			push_u16(out, attrs.len() as u16);
			for &(ks, ke, vs, ve) in &attrs {
				let klen = (ke - ks).min(u16::MAX as usize);
				let vlen = ve - vs;
				out.reserve(6 + klen + vlen);
				push_u16(out, klen as u16);
				push_lower_ascii(out, &bytes[ks..ks + klen]);
				push_u32(out, vlen as u32);
				out.extend_from_slice(&bytes[vs..ve]);
			}
			token_count = token_count.saturating_add(1);

			let in_svg = ns_scopes.last().copied() == Some(1);
			let is_svg_title;
			let is_rawtext;
			{
				let lname = &out[lower_start..lower_start + name_len];
				if !self_closing {
					if lname == b"svg" {
						ns_scopes.push(1);
						ns_counts[1] += 1;
					} else if lname == b"math" {
						ns_scopes.push(3);
						ns_counts[3] += 1;
					} else if in_svg && lname == b"foreignobject" {
						ns_scopes.push(2);
						ns_counts[2] += 1;
					}
				}
				is_svg_title = in_svg && lname == b"title";
				is_rawtext = !self_closing && !is_svg_title && is_rawtext_tag(lname);
			}

			if is_rawtext {
				// Copy the short tag name onto the stack so `out` can be mutated safely.
				let mut raw_tag = [0u8; 16];
				raw_tag[..name_len].copy_from_slice(&out[lower_start..lower_start + name_len]);
				if let Some((end_tag_start, end_tag_after)) =
					find_rawtext_end(bytes, p, &raw_tag[..name_len])
				{
					flush_text(out, &mut token_count, p, end_tag_start);
					out.push(TOK_END_TAG);
					push_u16(out, name_len as u16);
					out.extend_from_slice(&raw_tag[..name_len]);
					token_count = token_count.saturating_add(1);
					i = end_tag_after;
				} else {
					flush_text(out, &mut token_count, p, n);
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

	flush_text(out, &mut token_count, text_start, n);
	out[0..4].copy_from_slice(&token_count.to_le_bytes());
}

/// Tokenizes UTF-8 HTML bytes into the flat binary token format documented above.
pub fn tokenize_html(input: &str) -> Vec<u8> {
	let mut out = Vec::new();
	tokenize_html_into(input, &mut out);
	out
}

/// HTML5 §13.2.5.49: comments terminate at either `-->` (3 bytes) or `--!>` (4 bytes).
#[inline]
fn find_comment_end(haystack: &[u8]) -> Option<(usize, usize)> {
	let n = haystack.len();
	let mut pos = 0usize;
	while let Some(idx) = find_byte(haystack, pos, b'-') {
		if idx + 2 >= n {
			return None;
		}
		if haystack[idx + 1] == b'-' {
			if haystack[idx + 2] == b'>' {
				return Some((idx, 3));
			}
			if idx + 3 < n && haystack[idx + 2] == b'!' && haystack[idx + 3] == b'>' {
				return Some((idx, 4));
			}
		}
		pos = idx + 1;
	}
	None
}

#[inline]
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
	let first = *needle.first()?;
	let nlen = needle.len();
	let mut pos = 0usize;
	while let Some(idx) = find_byte(haystack, pos, first) {
		if idx + nlen > haystack.len() {
			return None;
		}
		if &haystack[idx..idx + nlen] == needle {
			return Some(idx);
		}
		pos = idx + 1;
	}
	None
}
