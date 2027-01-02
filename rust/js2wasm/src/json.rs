//! Zero-dependency JSON string escaping and formatting helpers.

const HEX: &[u8; 16] = b"0123456789abcdef";

pub fn push_json_str(out: &mut String, s: &str) {
	out.push('"');
	let bytes = s.as_bytes();
	let mut start = 0usize;
	for (i, &b) in bytes.iter().enumerate() {
		let esc = match b {
			b'"' => "\\\"",
			b'\\' => "\\\\",
			b'\x08' => "\\b",
			b'\x0c' => "\\f",
			b'\n' => "\\n",
			b'\r' => "\\r",
			b'\t' => "\\t",
			0..=0x1f => {
				if i > start {
					out.push_str(&s[start..i]);
				}
				let buf = [
					b'\\',
					b'u',
					b'0',
					b'0',
					HEX[(b >> 4) as usize],
					HEX[(b & 0xf) as usize],
				];
				out.push_str(std::str::from_utf8(&buf).unwrap());
				start = i + 1;
				continue;
			}
			_ => continue,
		};
		if i > start {
			out.push_str(&s[start..i]);
		}
		out.push_str(esc);
		start = i + 1;
	}
	if start < bytes.len() {
		out.push_str(&s[start..]);
	}
	out.push('"');
}

pub fn json_string(s: &str) -> String {
	let mut out = String::with_capacity(s.len() + 2);
	push_json_str(&mut out, s);
	out
}
