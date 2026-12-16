//! Low-level CSS byte classification, comment stripping, escape decoding,
//! URL security validation, and `</style>` breakout escaping.

#[inline]
pub fn is_css_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0C)
}

#[inline]
pub fn is_hex_digit(b: u8) -> bool {
    b.is_ascii_hexdigit()
}

#[inline]
pub fn is_ascii_alpha(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

#[inline]
pub fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

#[inline]
pub fn is_ident_or_colon(b: u8) -> bool {
    is_ident_char(b) || b == b':'
}

#[inline]
pub fn is_alnum_or_underscore(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
pub fn trim_css(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && is_css_space(bytes[start]) {
        start += 1;
    }
    while end > start && is_css_space(bytes[end - 1]) {
        end -= 1;
    }
    &s[start..end]
}

#[inline]
pub fn eq_ascii_ignore_case(a: &[u8], b: &[u8]) -> bool {
    a.eq_ignore_ascii_case(b)
}

#[inline]
pub fn match_ascii_lower_at(bytes: &[u8], pos: usize, lower: &[u8]) -> bool {
    if pos + lower.len() > bytes.len() {
        return false;
    }
    for (k, &expected) in lower.iter().enumerate() {
        if bytes[pos + k].to_ascii_lowercase() != expected {
            return false;
        }
    }
    true
}

/// Strip CSS `/* ... */` comments outside quoted strings.
pub fn strip_comments(css: &str) -> std::borrow::Cow<'_, str> {
    let bytes = css.as_bytes();
    if !contains_comment_start(bytes) {
        return std::borrow::Cow::Borrowed(css);
    }
    let mut out = String::with_capacity(css.len());
    let len = bytes.len();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;

    while i < len {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' && i + 1 < len {
                i += 2;
                continue;
            }
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            if i > last_copy {
                out.push_str(&css[last_copy..i]);
            }
            let mut end = i + 2;
            let mut found = false;
            while end + 1 < len {
                if bytes[end] == b'*' && bytes[end + 1] == b'/' {
                    i = end + 2;
                    found = true;
                    break;
                }
                end += 1;
            }
            if !found {
                i = len;
            }
            last_copy = i;
            continue;
        }
        i += 1;
    }

    if last_copy == 0 {
        return std::borrow::Cow::Borrowed(css);
    }
    if last_copy < len {
        out.push_str(&css[last_copy..]);
    }
    std::borrow::Cow::Owned(out)
}

#[inline]
fn contains_comment_start(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'/' && bytes[i + 1] == b'*' {
            return true;
        }
        i += 1;
    }
    false
}

/// Decode CSS backslash escapes.
/// When `decode_all` is false, escapes inside quoted strings are left untouched and
/// only ASCII identifier/colon hex escapes or identifier single-char escapes are decoded.
pub fn decode_css_escapes<'a>(input: &'a str, decode_all: bool) -> std::borrow::Cow<'a, str> {
    let bytes = input.as_bytes();
    if !bytes.contains(&b'\\') {
        return std::borrow::Cow::Borrowed(input);
    }
    let mut out = String::new();
    let len = bytes.len();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;

    while i < len {
        let c = bytes[i];
        if !decode_all {
            if quote != 0 {
                if c == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if c == quote {
                    quote = 0;
                }
                i += 1;
                continue;
            }
            if c == b'"' || c == b'\'' {
                quote = c;
                i += 1;
                continue;
            }
        }

        if c == b'\\' && i + 1 < len {
            let next = bytes[i + 1];
            if is_hex_digit(next) {
                let mut end = i + 2;
                let limit = (i + 7).min(len);
                while end < limit && is_hex_digit(bytes[end]) {
                    end += 1;
                }
                let cp = parse_hex_u32(&bytes[i + 1..end]);
                let mut after = end;
                if after < len {
                    let after_code = bytes[after];
                    if after_code == b'\r' && after + 1 < len && bytes[after + 1] == b'\n' {
                        after += 2;
                    } else if is_css_space(after_code) {
                        after += 1;
                    }
                }
                let decoded_char = if cp == 0 || cp > 0x10_FFFF || (0xD800..=0xDFFF).contains(&cp) {
                    '\u{FFFD}'
                } else {
                    char::from_u32(cp).unwrap_or('\u{FFFD}')
                };
                let should_replace = decode_all
                    || (decoded_char.is_ascii() && is_ident_or_colon(decoded_char as u8));
                if should_replace {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&input[last_copy..i]);
                    out.push(decoded_char);
                    last_copy = after;
                }
                i = after;
                continue;
            }
            if next == b'\n' || next == b'\r' || next == 0x0C {
                let skip = if next == b'\r' && i + 2 < len && bytes[i + 2] == b'\n' {
                    3
                } else {
                    2
                };
                if decode_all {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&input[last_copy..i]);
                    last_copy = i + skip;
                }
                i += skip;
                continue;
            }
            // Non-hex, non-newline escaped char (may be multi-byte UTF-8).
            let next_char = input[i + 1..].chars().next().unwrap();
            let char_len = next_char.len_utf8();
            if decode_all || (next_char.is_ascii() && is_ident_char(next_char as u8)) {
                if out.is_empty() {
                    out.reserve(len);
                }
                out.push_str(&input[last_copy..i]);
                out.push(next_char);
                last_copy = i + 1 + char_len;
            }
            i += 1 + char_len;
            continue;
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return std::borrow::Cow::Borrowed(input);
    }
    if last_copy < len {
        out.push_str(&input[last_copy..]);
    }
    std::borrow::Cow::Owned(out)
}

#[inline]
fn parse_hex_u32(bytes: &[u8]) -> u32 {
    let mut acc: u32 = 0;
    for &b in bytes {
        let v = match b {
            b'0'..=b'9' => (b - b'0') as u32,
            b'a'..=b'f' => (b - b'a' + 10) as u32,
            b'A'..=b'F' => (b - b'A' + 10) as u32,
            _ => 0,
        };
        acc = (acc << 4) | v;
    }
    acc
}

/// Checks whether a CSS URL is unsafe (`javascript:`, `vbscript:`, `livescript:`,
/// `mocha:`, or a non-allowlisted `data:` URI such as `data:text/html`).
pub fn is_unsafe_css_url(raw_url: &str) -> bool {
    let decoded = decode_css_escapes(raw_url, true);
    let mut compact = String::with_capacity(decoded.len());
    for ch in decoded.chars() {
        if (ch as u32) > 0x20 {
            compact.push(ch.to_ascii_lowercase());
        }
    }
    if compact.is_empty() {
        return false;
    }
    if compact.starts_with("javascript:")
        || compact.starts_with("vbscript:")
        || compact.starts_with("livescript:")
        || compact.starts_with("mocha:")
    {
        return true;
    }
    if let Some(rest) = compact.strip_prefix("data:") {
        return !is_safe_css_data_rest(rest);
    }
    false
}

/// Matches the suffix after `data:` against `SAFE_CSS_DATA_RE`:
/// `(?:,|(?:image/(?:png|jpeg|jpg|gif|webp|bmp|ico|x-icon|avif|svg+xml)|font/[a-z0-9.+-]+|application/(?:font-woff2?|vnd.ms-fontobject|x-font-(?:ttf|woff|opentype)))[;,])`
fn is_safe_css_data_rest(rest: &str) -> bool {
    if rest.starts_with(',') {
        return true;
    }
    let after_mime = if let Some(img) = rest.strip_prefix("image/") {
        const IMG_SUBTYPES: &[&str] = &[
            "png", "jpeg", "jpg", "gif", "webp", "bmp", "ico", "x-icon", "avif", "svg+xml",
        ];
        IMG_SUBTYPES.iter().find_map(|sub| img.strip_prefix(sub))
    } else if let Some(font) = rest.strip_prefix("font/") {
        let bytes = font.as_bytes();
        let mut n = 0;
        while n < bytes.len()
            && (bytes[n].is_ascii_lowercase()
                || bytes[n].is_ascii_digit()
                || matches!(bytes[n], b'.' | b'+' | b'-'))
        {
            n += 1;
        }
        if n > 0 { Some(&font[n..]) } else { None }
    } else if let Some(app) = rest.strip_prefix("application/") {
        const APP_SUBTYPES: &[&str] = &[
            "font-woff2",
            "font-woff",
            "vnd.ms-fontobject",
            "x-font-ttf",
            "x-font-woff",
            "x-font-opentype",
        ];
        APP_SUBTYPES.iter().find_map(|sub| app.strip_prefix(sub))
    } else {
        None
    };

    match after_mime {
        Some(tail) => tail.starts_with(';') || tail.starts_with(','),
        None => false,
    }
}

/// Push `s` into `out`, escaping any `</style` (case-insensitive) as `<\/style`.
#[inline]
pub fn push_escape_closing_style(out: &mut String, s: &str) {
    let bytes = s.as_bytes();
    if !contains_lt_slash(bytes) {
        out.push_str(s);
        return;
    }
    let len = bytes.len();
    let mut last_copy = 0;
    let mut i = 0;
    while i + 7 <= len {
        if bytes[i] == b'<'
            && bytes[i + 1] == b'/'
            && match_ascii_lower_at(bytes, i + 2, b"style")
        {
            out.push_str(&s[last_copy..i]);
            out.push_str("<\\/style");
            i += 7;
            last_copy = i;
            continue;
        }
        i += 1;
    }
    if last_copy < len {
        out.push_str(&s[last_copy..]);
    }
}

#[inline]
fn contains_lt_slash(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'/' {
            return true;
        }
        i += 1;
    }
    false
}
