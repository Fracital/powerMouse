//! CSS selector remapping, URL rewriting/extraction, custom property namespacing,
//! viewport unit scoping, `rem` unit rewriting, animation & font-family rewriting.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::scanner::{
    decode_css_escapes, is_alnum_or_underscore, is_ascii_alpha, is_css_space, is_ident_char,
    is_unsafe_css_url_decoded, match_ascii_lower_at, push_escape_closing_style, trim_css,
};

#[derive(Debug, Clone)]
pub struct UrlPatch {
    pub target: u8, // 0 = css, 1 = fontFacesCss, 2 = propertiesCss
    pub is_font: u8,
    pub byte_offset: u32,
    pub byte_len: u32,
    pub raw_url: String,
}

pub fn unquote_font_family(name: &str) -> &str {
    let t = trim_css(name);
    let b = t.as_bytes();
    if b.len() >= 2 && ((b[0] == b'"' && b[b.len() - 1] == b'"') || (b[0] == b'\'' && b[b.len() - 1] == b'\'')) {
        return &t[1..b.len() - 1];
    }
    t
}

pub fn split_top_level_by_comma(input: &str) -> Vec<&str> {
    let bytes = input.as_bytes();
    if !bytes.contains(&b',') {
        return vec![input];
    }
    let mut out = Vec::with_capacity(4);
    let len = bytes.len();
    let mut depth: u32 = 0;
    let mut start = 0;
    let mut i = 0;
    while i < len {
        let c = bytes[i];
        if c == b'"' || c == b'\'' {
            let q = c;
            i += 1;
            while i < len {
                let qc = bytes[i];
                if qc == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                i += 1;
                if qc == q {
                    break;
                }
            }
            continue;
        }
        if c == b'(' {
            depth += 1;
        } else if c == b')' && depth > 0 {
            depth -= 1;
        } else if c == b',' && depth == 0 {
            out.push(&input[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&input[start..]);
    out
}

pub fn extract_import_url(prelude: &str) -> Option<&str> {
    let trimmed = trim_css(prelude);
    let tb = trimmed.as_bytes();
    if tb.is_empty() {
        return None;
    }
    // Check leading quoted string first so `url(...)` inside trailing `supports(...)`
    // is never mistaken for the `@import` target.
    if tb[0] == b'"' || tb[0] == b'\'' {
        let q = tb[0];
        let mut j = 1;
        while j < tb.len() {
            if tb[j] == b'\\' && j + 1 < tb.len() {
                j += 2;
                continue;
            }
            if tb[j] == q {
                return Some(&trimmed[1..j]);
            }
            j += 1;
        }
        return None;
    }
    // Check leading `url(...)`
    if tb.len() >= 4 && match_ascii_lower_at(tb, 0, b"url(") {
        if let Some((raw, _)) = find_url_func_end(trimmed, 0) {
            return Some(raw);
        }
    }
    None
}

fn find_url_func_end(s: &str, i: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut j = i + 4;
    while j < len && is_css_space(bytes[j]) {
        j += 1;
    }
    let q_code = if j < len { bytes[j] } else { 0 };
    if q_code == b'"' || q_code == b'\'' {
        let str_start = j + 1;
        j += 1;
        while j < len {
            let qc = bytes[j];
            if qc == b'\\' && j + 1 < len {
                j += 2;
                continue;
            }
            if qc == q_code {
                break;
            }
            j += 1;
        }
        let raw = &s[str_start..j];
        if j < len && bytes[j] == q_code {
            j += 1;
        }
        while j < len && is_css_space(bytes[j]) {
            j += 1;
        }
        if j < len && bytes[j] == b')' {
            return Some((raw, j + 1));
        }
        None
    } else {
        let raw_start = j;
        let mut depth: u32 = 0;
        let mut end_idx = None;
        while j < len {
            let uc = bytes[j];
            if uc == b'\\' && j + 1 < len {
                j += 2;
                continue;
            }
            if uc == b'(' {
                depth += 1;
            } else if uc == b')' {
                if depth == 0 {
                    end_idx = Some(j + 1);
                    break;
                }
                depth -= 1;
            }
            j += 1;
        }
        let end = end_idx?;
        Some((trim_css(&s[raw_start..j]), end))
    }
}

fn match_image_set_open(bytes: &[u8], i: usize) -> Option<usize> {
    if i > 0 && is_ident_char(bytes[i - 1]) {
        return None;
    }
    if (bytes[i] | 32) == b'i' && match_ascii_lower_at(bytes, i, b"image-set(") {
        return Some(i + 10);
    }
    if bytes[i] == b'-' && match_ascii_lower_at(bytes, i, b"-webkit-image-set(") {
        return Some(i + 18);
    }
    None
}

fn push_escaped_url_inner(out: &mut String, s: &str) {
    // Escape `"` -> `\"` and `</style` -> `<\/style`
    if !s.contains('"') {
        push_escape_closing_style(out, s);
        return;
    }
    let mut first = true;
    for part in s.split('"') {
        if !first {
            out.push_str("\\\"");
        }
        first = false;
        push_escape_closing_style(out, part);
    }
}

fn emit_resolved_url_token(
    out: &mut String,
    target: u8,
    is_font: u8,
    raw: &str,
    record_patches: bool,
    patches: &mut Vec<UrlPatch>,
) {
    let decoded = decode_css_escapes(raw, true);
    let trimmed = trim_css(&decoded);
    if is_unsafe_css_url_decoded(trimmed) {
        out.push_str("data:,");
        return;
    }
    // Handle double-escaped payloads (`\\6a avascript:...`) without decoding
    // safe URLs a second time.
    if trimmed.as_bytes().contains(&b'\\') {
        let redecoded = decode_css_escapes(trimmed, true);
        if is_unsafe_css_url_decoded(&redecoded) {
            out.push_str("data:,");
            return;
        }
    }
    if record_patches {
        let start = out.len() as u32;
        push_escaped_url_inner(out, trimmed);
        let end = out.len() as u32;
        patches.push(UrlPatch {
            target,
            is_font,
            byte_offset: start,
            byte_len: end - start,
            raw_url: raw.to_string(),
        });
    } else {
        push_escaped_url_inner(out, trimmed);
    }
}

fn write_image_set_body(
    out: &mut String,
    target: u8,
    is_font: u8,
    body: &str,
    record_patches: bool,
    patches: &mut Vec<UrlPatch>,
) {
    let bytes = body.as_bytes();
    let len = bytes.len();
    let mut last_copy = 0;
    let mut i = 0;
    let mut depth: u32 = 0;

    while i < len {
        let c = bytes[i];
        if c == b'"' || c == b'\'' {
            let str_start = i + 1;
            let mut j = str_start;
            while j < len {
                let qc = bytes[j];
                if qc == b'\\' && j + 1 < len {
                    j += 2;
                    continue;
                }
                if qc == c {
                    break;
                }
                j += 1;
            }
            let end_idx = if j < len && bytes[j] == c { j + 1 } else { j };
            if depth == 0 {
                push_escape_closing_style(out, &body[last_copy..i]);
                out.push('"');
                emit_resolved_url_token(
                    out,
                    target,
                    is_font,
                    &body[str_start..j],
                    record_patches,
                    patches,
                );
                out.push('"');
                last_copy = end_idx;
            }
            i = end_idx;
            continue;
        }
        if (c | 32) == b'u'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'r'
            && (bytes[i + 2] | 32) == b'l'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            if let Some((raw, end_idx)) = find_url_func_end(body, i) {
                push_escape_closing_style(out, &body[last_copy..i]);
                out.push_str("url(\"");
                emit_resolved_url_token(out, target, is_font, raw, record_patches, patches);
                out.push_str("\")");
                last_copy = end_idx;
                i = end_idx;
                continue;
            }
        }
        if c == b'(' {
            depth += 1;
        } else if c == b')' && depth > 0 {
            depth -= 1;
        }
        i += 1;
    }

    if last_copy < len {
        push_escape_closing_style(out, &body[last_copy..]);
    }
}

/// Write `value` into `out`, rewriting `url(...)` and `image-set(...)` / `-webkit-image-set(...)`,
/// blocking unsafe URLs, escaping `</style`, and optionally recording URL patches with exact byte offsets.
/// Build a table mapping each `(` index in `bytes[base..]` to its matching `)`
/// index (`u32::MAX` if unclosed). Called lazily only after an unclosed paren
/// scan encounters a trailing `)`.
pub(crate) fn build_paren_close_map(bytes: &[u8], base: usize) -> Vec<u32> {
    let len = bytes.len();
    let mut map = vec![u32::MAX; len - base];
    let mut stack: Vec<usize> = Vec::new();
    let mut k = base;
    let mut kq: u8 = 0;
    while k < len {
        let kc = bytes[k];
        if kq != 0 {
            if kc == b'\\' && k + 1 < len {
                k += 2;
                continue;
            }
            if kc == kq {
                kq = 0;
            }
        } else if kc == b'"' || kc == b'\'' {
            kq = kc;
        } else if kc == b'(' {
            stack.push(k);
        } else if kc == b')' {
            if let Some(op) = stack.pop() {
                map[op - base] = k as u32;
            }
        }
        k += 1;
    }
    map
}

pub fn write_value_with_urls(
    out: &mut String,
    target: u8,
    is_font: u8,
    value: &str,
    record_patches: bool,
    patches: &mut Vec<UrlPatch>,
) {
    let normalized = decode_css_escapes(value, false);
    let s = normalized.as_ref();
    let bytes = s.as_bytes();
    if !bytes.contains(&b'(') || !has_url_func_hint(bytes) {
        push_escape_closing_style(out, s);
        return;
    }

    let len = bytes.len();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    // Built lazily only after an unclosed `image-set(` sees a trailing `)` so
    // malformed nested inputs stay O(N) without penalizing valid stylesheets.
    let mut paren_close_map: Option<(usize, Vec<u32>)> = None;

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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if let Some(img_set_start) = match_image_set_open(bytes, i) {
            let open_idx = img_set_start - 1;
            let close_opt = if let Some((base, ref map)) = paren_close_map {
                let cidx = map[open_idx - base];
                if cidx == u32::MAX {
                    None
                } else {
                    Some(cidx as usize)
                }
            } else {
                let mut j = img_set_start;
                let mut depth: u32 = 1;
                let mut inner_quote: u8 = 0;
                let mut saw_close = false;
                while j < len && depth > 0 {
                    let ic = bytes[j];
                    if inner_quote != 0 {
                        if ic == b'\\' && j + 1 < len {
                            j += 2;
                            continue;
                        }
                        if ic == inner_quote {
                            inner_quote = 0;
                        }
                    } else if ic == b'"' || ic == b'\'' {
                        inner_quote = ic;
                    } else if ic == b'(' {
                        depth += 1;
                    } else if ic == b')' {
                        saw_close = true;
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    j += 1;
                }
                if depth == 0 {
                    Some(j)
                } else if !saw_close {
                    break;
                } else {
                    paren_close_map = Some((open_idx, build_paren_close_map(bytes, open_idx)));
                    None
                }
            };
            if let Some(j) = close_opt {
                push_escape_closing_style(out, &s[last_copy..img_set_start]);
                write_image_set_body(
                    out,
                    target,
                    is_font,
                    &s[img_set_start..j],
                    record_patches,
                    patches,
                );
                out.push(')');
                last_copy = j + 1;
                i = j + 1;
                continue;
            }
            i = img_set_start;
            continue;
        }
        if (c | 32) == b'u'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'r'
            && (bytes[i + 2] | 32) == b'l'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let open_idx = i + 3;
            if let Some((base, ref map)) = paren_close_map {
                if map[open_idx - base] == u32::MAX {
                    i += 4;
                    continue;
                }
            }
            if let Some((raw, end_idx)) = find_url_func_end(s, i) {
                push_escape_closing_style(out, &s[last_copy..i]);
                out.push_str("url(\"");
                emit_resolved_url_token(out, target, is_font, raw, record_patches, patches);
                out.push_str("\")");
                last_copy = end_idx;
                i = end_idx;
                continue;
            }
            if paren_close_map.is_none() {
                paren_close_map = Some((open_idx, build_paren_close_map(bytes, open_idx)));
            }
            i += 4;
            continue;
        }
        i += 1;
    }

    if last_copy < len {
        push_escape_closing_style(out, &s[last_copy..]);
    }
}

#[inline]
fn has_url_func_hint(bytes: &[u8]) -> bool {
    let len = bytes.len();
    let mut i = 0;
    while i + 3 < len {
        let lo = bytes[i] | 32;
        if lo == b'u'
            && (bytes[i + 1] | 32) == b'r'
            && (bytes[i + 2] | 32) == b'l'
            && bytes[i + 3] == b'('
        {
            return true;
        }
        if lo == b'i'
            && i + 9 < len
            && (bytes[i + 1] | 32) == b'm'
            && match_ascii_lower_at(bytes, i, b"image-set")
        {
            return true;
        }
        i += 1;
    }
    false
}

#[inline]
fn has_remap_hint(bytes: &[u8]) -> bool {
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        let c = bytes[i];
        if c == b':' && i + 1 < len {
            match bytes[i + 1] | 32 {
                b'r' if match_ascii_lower_at(bytes, i + 1, b"root") => return true,
                b'd' if match_ascii_lower_at(bytes, i + 1, b"defined") => return true,
                b'h' if match_ascii_lower_at(bytes, i + 1, b"host-context(") => return true,
                _ => {}
            }
        } else if (c | 32) == b'h' && match_ascii_lower_at(bytes, i, b"html") {
            return true;
        } else if (c | 32) == b'b' && match_ascii_lower_at(bytes, i, b"body") {
            return true;
        }
        i += 1;
    }
    false
}

/// Remap `:root`, `html`, `body` (including `*|html` / `*|body`) selectors and neutralize
/// `:host-context(...)` and combinator-preceded `* html` / `:first-child+html` IE6/IE7 hacks.
#[inline]
fn is_preceded_by_of_kw(bytes: &[u8], k_prev: usize) -> bool {
    k_prev >= 3
        && is_css_space(bytes[k_prev - 3])
        && (bytes[k_prev - 2] | 32) == b'o'
        && (bytes[k_prev - 1] | 32) == b'f'
}

pub fn remap_root_selector<'a>(
    selector_text: &'a str,
    html_sel: &str,
    html_type_sel: &str,
    body_type_sel: &str,
) -> Cow<'a, str> {
    let decoded = decode_css_escapes(selector_text, false);
    let bytes = decoded.as_bytes();
    if !has_remap_hint(bytes) {
        return decoded;
    }
    let s = decoded.as_ref();
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut attr_depth: u32 = 0;
    let mut paren_depth: u32 = 0;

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
        if c == b'[' {
            attr_depth += 1;
            i += 1;
            continue;
        }
        if c == b']' {
            if attr_depth > 0 {
                attr_depth -= 1;
            }
            i += 1;
            continue;
        }
        if attr_depth > 0 {
            i += 1;
            continue;
        }
        if c == b'(' {
            paren_depth += 1;
            i += 1;
            continue;
        }
        if c == b')' {
            if paren_depth > 0 {
                paren_depth -= 1;
            }
            i += 1;
            continue;
        }

        let prev_code = if i > 0 { bytes[i - 1] } else { 0 };

        if c == b':' && prev_code != b':' {
            // Neutralize `:host-context(...)`
            if i + 14 <= len && match_ascii_lower_at(bytes, i + 1, b"host-context(") {
                let mut j = i + 14;
                let mut depth: u32 = 1;
                let mut inner_quote: u8 = 0;
                while j < len && depth > 0 {
                    let ic = bytes[j];
                    if inner_quote != 0 {
                        if ic == b'\\' && j + 1 < len {
                            j += 2;
                            continue;
                        }
                        if ic == inner_quote {
                            inner_quote = 0;
                        }
                    } else if ic == b'"' || ic == b'\'' {
                        inner_quote = ic;
                    } else if ic == b'(' {
                        depth += 1;
                    } else if ic == b')' {
                        depth -= 1;
                    }
                    j += 1;
                }
                if out.is_empty() {
                    out.reserve(len + 16);
                }
                out.push_str(&s[last_copy..i]);
                out.push_str(":not(*)");
                last_copy = j;
                i = j;
                continue;
            }

            // `:root`
            if match_ascii_lower_at(bytes, i + 1, b"root") {
                let next_code = if i + 5 < len { bytes[i + 5] } else { 0 };
                if !is_ident_char(next_code) {
                    let mut k_prev = i;
                    while k_prev > 0 && is_css_space(bytes[k_prev - 1]) {
                        k_prev -= 1;
                    }
                    let non_space_prev = if k_prev > 0 { bytes[k_prev - 1] } else { 0 };
                    let preceded_by_combinator = non_space_prev != 0
                        && non_space_prev != b','
                        && non_space_prev != b'('
                        && !is_preceded_by_of_kw(bytes, k_prev)
                        && (is_css_space(prev_code)
                            || prev_code == b'>'
                            || prev_code == b'+'
                            || prev_code == b'~');
                    if preceded_by_combinator {
                        if out.is_empty() {
                            out.reserve(len + 16);
                        }
                        out.push_str(&s[last_copy..i]);
                        out.push_str(":not(*)");
                        last_copy = i + 5;
                        i += 5;
                        continue;
                    }
                    if out.is_empty() {
                        out.reserve(len + 16);
                    }
                    out.push_str(&s[last_copy..i]);
                    out.push_str(html_sel);
                    last_copy = i + 5;
                    i += 5;
                    continue;
                }
            }

            // `:not( :defined )`
            if i + 5 <= len && match_ascii_lower_at(bytes, i + 1, b"not(") {
                let mut j = i + 5;
                while j < len && is_css_space(bytes[j]) {
                    j += 1;
                }
                if j + 8 <= len
                    && bytes[j] == b':'
                    && match_ascii_lower_at(bytes, j + 1, b"defined")
                {
                    let mut k = j + 8;
                    while k < len && is_css_space(bytes[k]) {
                        k += 1;
                    }
                    if k < len && bytes[k] == b')' {
                        if out.is_empty() {
                            out.reserve(len + 32);
                        }
                        out.push_str(&s[last_copy..i]);
                        out.push_str(":not(:defined):not([data-vdom-defined])");
                        last_copy = k + 1;
                        i = k + 1;
                        continue;
                    }
                }
            }

            // Standalone `:defined`
            if i + 8 <= len && match_ascii_lower_at(bytes, i + 1, b"defined") {
                let next_code = if i + 8 < len { bytes[i + 8] } else { 0 };
                if !is_ident_char(next_code) {
                    if out.is_empty() {
                        out.reserve(len + 32);
                    }
                    out.push_str(&s[last_copy..i]);
                    out.push_str(":is(:defined, [data-vdom-defined])");
                    last_copy = i + 8;
                    i += 8;
                    continue;
                }
            }
        }

        // `html` and `body` type selectors (with optional universal `*|` namespace prefix)
        let lower = c | 32;
        if lower == b'h' || lower == b'b' {
            let has_universal_ns = i >= 2 && bytes[i - 1] == b'|' && bytes[i - 2] == b'*';
            let replace_start = if has_universal_ns { i - 2 } else { i };
            let boundary_prev = if replace_start > 0 {
                bytes[replace_start - 1]
            } else {
                0
            };
            if boundary_prev == 0
                || is_css_space(boundary_prev)
                || matches!(boundary_prev, b',' | b'>' | b'+' | b'~' | b'(')
            {
                let is_html = lower == b'h' && match_ascii_lower_at(bytes, i, b"html");
                let is_body = !is_html && lower == b'b' && match_ascii_lower_at(bytes, i, b"body");
                if is_html || is_body {
                    let after_code = if i + 4 < len { bytes[i + 4] } else { 0 };
                    if after_code != b'|' && !is_ident_char(after_code) {
                        let mut replacement = if is_html {
                            html_type_sel
                        } else {
                            body_type_sel
                        };
                        if is_html {
                            let mut k_prev = replace_start;
                            while k_prev > 0 && is_css_space(bytes[k_prev - 1]) {
                                k_prev -= 1;
                            }
                            let non_space_prev = if k_prev > 0 { bytes[k_prev - 1] } else { 0 };
                            if non_space_prev != 0
                                && non_space_prev != b','
                                && non_space_prev != b'('
                                && !is_preceded_by_of_kw(bytes, k_prev)
                            {
                                replacement = ":not(*)";
                            }
                        }
                        if out.is_empty() {
                            out.reserve(len + 32);
                        }
                        out.push_str(&s[last_copy..replace_start]);
                        out.push_str(replacement);
                        last_copy = i + 4;
                        i += 4;
                        continue;
                    }
                }
            }
        }

        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return decoded;
    }
    if last_copy < len {
        out.push_str(&s[last_copy..]);
    }
    Cow::Owned(out)
}

/// Remap `:host-context(html...)` and `:host-context(:root...)` selectors in
/// ShadowRoot CSS to `:host-context(div:where(.vdom-html)...)` /
/// `:host-context(.vdom-html...)` and rewrite `:defined` / `:not(:defined)` pseudo-classes.
pub fn remap_shadow_root_selector<'a>(
    selector_text: &'a str,
    html_sel: &str,
    html_type_sel: &str,
    body_type_sel: &str,
) -> Cow<'a, str> {
    let decoded = decode_css_escapes(selector_text, false);
    let bytes = decoded.as_bytes();
    if !has_remap_hint(bytes) {
        return decoded;
    }
    let s = decoded.as_ref();
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut attr_depth: u32 = 0;
    let mut paren_close_map: Option<(usize, Vec<u32>)> = None;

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
        if c == b'[' {
            attr_depth += 1;
            i += 1;
            continue;
        }
        if c == b']' {
            if attr_depth > 0 {
                attr_depth -= 1;
            }
            i += 1;
            continue;
        }
        if attr_depth > 0 {
            i += 1;
            continue;
        }

        let prev_code = if i > 0 { bytes[i - 1] } else { 0 };
        if c == b':' && prev_code != b':' {
            // Remap `html` / `:root` / `body` inside `:host-context(...)`
            if i + 14 <= len && match_ascii_lower_at(bytes, i + 1, b"host-context(") {
                let open_idx = i + 13;
                if let Some((base, ref map)) = paren_close_map {
                    if map[open_idx - base] == u32::MAX {
                        i += 14;
                        continue;
                    }
                }
                let mut j = i + 14;
                let mut depth: u32 = 1;
                let mut inner_quote: u8 = 0;
                let mut saw_close = false;
                while j < len && depth > 0 {
                    let ic = bytes[j];
                    if inner_quote != 0 {
                        if ic == b'\\' && j + 1 < len {
                            j += 2;
                            continue;
                        }
                        if ic == inner_quote {
                            inner_quote = 0;
                        }
                    } else if ic == b'"' || ic == b'\'' {
                        inner_quote = ic;
                    } else if ic == b'(' {
                        depth += 1;
                    } else if ic == b')' {
                        saw_close = true;
                        depth -= 1;
                    }
                    j += 1;
                }
                if depth == 0 {
                    let inner = &s[i + 14..j - 1];
                    let remapped_inner =
                        remap_root_selector(inner, html_sel, html_type_sel, body_type_sel);
                    if out.is_empty() {
                        out.reserve(len + 16);
                    }
                    out.push_str(&s[last_copy..i]);
                    out.push_str(":host-context(");
                    out.push_str(&remapped_inner);
                    out.push(')');
                    last_copy = j;
                    i = j;
                    continue;
                }
                if !saw_close {
                    break;
                }
                if paren_close_map.is_none() {
                    paren_close_map = Some((open_idx, build_paren_close_map(bytes, open_idx)));
                }
                i += 14;
                continue;
            }

            // `:not( :defined )`
            if i + 5 <= len && match_ascii_lower_at(bytes, i + 1, b"not(") {
                let mut j = i + 5;
                while j < len && is_css_space(bytes[j]) {
                    j += 1;
                }
                if j + 8 <= len
                    && bytes[j] == b':'
                    && match_ascii_lower_at(bytes, j + 1, b"defined")
                {
                    let mut k = j + 8;
                    while k < len && is_css_space(bytes[k]) {
                        k += 1;
                    }
                    if k < len && bytes[k] == b')' {
                        if out.is_empty() {
                            out.reserve(len + 32);
                        }
                        out.push_str(&s[last_copy..i]);
                        out.push_str(":not(:defined):not([data-vdom-defined])");
                        last_copy = k + 1;
                        i = k + 1;
                        continue;
                    }
                }
            }

            // Standalone `:defined`
            if i + 8 <= len && match_ascii_lower_at(bytes, i + 1, b"defined") {
                let next_code = if i + 8 < len { bytes[i + 8] } else { 0 };
                if !is_ident_char(next_code) {
                    if out.is_empty() {
                        out.reserve(len + 32);
                    }
                    out.push_str(&s[last_copy..i]);
                    out.push_str(":is(:defined, [data-vdom-defined])");
                    last_copy = i + 8;
                    i += 8;
                    continue;
                }
            }
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return decoded;
    }
    if last_copy < len {
        out.push_str(&s[last_copy..]);
    }
    Cow::Owned(out)
}

/// Remap selectors inside `@scope (<start>) to (<end>)` prelude parentheses.
pub fn remap_scope_prelude<'a>(
    prelude: &'a str,
    html_sel: &str,
    html_type_sel: &str,
    body_type_sel: &str,
) -> Cow<'a, str> {
    let bytes = prelude.as_bytes();
    if !bytes.contains(&b'(') || !has_remap_hint(bytes) {
        return Cow::Borrowed(prelude);
    }
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut paren_close_map: Option<(usize, Vec<u32>)> = None;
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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' {
            if let Some((base, ref map)) = paren_close_map {
                if map[i - base] == u32::MAX {
                    i += 1;
                    continue;
                }
            }
            let mut j = i + 1;
            let mut depth: u32 = 1;
            let mut iq: u8 = 0;
            let mut saw_close = false;
            while j < len && depth > 0 {
                let ic = bytes[j];
                if iq != 0 {
                    if ic == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if ic == iq {
                        iq = 0;
                    }
                } else if ic == b'"' || ic == b'\'' {
                    iq = ic;
                } else if ic == b'(' {
                    depth += 1;
                } else if ic == b')' {
                    saw_close = true;
                    depth -= 1;
                }
                j += 1;
            }
            if depth == 0 {
                let inner = &prelude[i + 1..j - 1];
                let remapped = remap_root_selector(inner, html_sel, html_type_sel, body_type_sel);
                if matches!(remapped, Cow::Owned(_)) {
                    if out.is_empty() {
                        out.reserve(len + 32);
                    }
                    out.push_str(&prelude[last_copy..i + 1]);
                    out.push_str(&remapped);
                    out.push(')');
                    last_copy = j;
                }
                i = j;
                continue;
            }
            if !saw_close {
                break;
            }
            if paren_close_map.is_none() {
                paren_close_map = Some((i, build_paren_close_map(bytes, i)));
            }
            i += 1;
            continue;
        }
        i += 1;
    }
    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(prelude);
    }
    if last_copy < len {
        out.push_str(&prelude[last_copy..]);
    }
    Cow::Owned(out)
}

#[inline]
fn is_custom_prop_ident_byte(b: u8) -> bool {
    is_ident_char(b) || b >= 0x80
}

pub fn namespace_custom_properties_in_container_prelude<'a>(
    prelude: &'a str,
    full_prefix: &str,
) -> Cow<'a, str> {
    if !prelude.contains("--") || !prelude.contains('(') {
        return Cow::Borrowed(prelude);
    }
    let bytes = prelude.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut paren_close_map: Option<(usize, Vec<u32>)> = None;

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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if (c | 32) == b's'
            && match_ascii_lower_at(bytes, i, b"style(")
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let open_idx = i + 5;
            if let Some((base, ref map)) = paren_close_map {
                if map[open_idx - base] == u32::MAX {
                    i += 6;
                    continue;
                }
            }
            let body_start = i + 6;
            let mut j = body_start;
            let mut depth: u32 = 1;
            let mut iq: u8 = 0;
            let mut saw_close = false;
            while j < len && depth > 0 {
                let ic = bytes[j];
                if iq != 0 {
                    if ic == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if ic == iq {
                        iq = 0;
                    }
                } else if ic == b'"' || ic == b'\'' {
                    iq = ic;
                } else if ic == b'(' {
                    depth += 1;
                } else if ic == b')' {
                    saw_close = true;
                    depth -= 1;
                }
                j += 1;
            }
            if depth == 0 {
                let body = &prelude[body_start..j - 1];
                let rewritten = namespace_style_query_body(body, full_prefix);
                if rewritten != body {
                    if out.is_empty() {
                        out.reserve(len + 16);
                    }
                    out.push_str(&prelude[last_copy..body_start]);
                    out.push_str(&rewritten);
                    out.push(')');
                    last_copy = j;
                }
                i = j;
                continue;
            }
            if !saw_close {
                break;
            }
            if paren_close_map.is_none() {
                paren_close_map = Some((open_idx, build_paren_close_map(bytes, open_idx)));
            }
            i += 6;
            continue;
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(prelude);
    }
    if last_copy < len {
        out.push_str(&prelude[last_copy..]);
    }
    Cow::Owned(out)
}

fn namespace_style_query_body(body: &str, full_prefix: &str) -> String {
    let bytes = body.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 16);
    let mut quote: u8 = 0;
    let mut paren_stack: Vec<bool> = vec![false]; // after_colon per paren level
    let mut i = 0;
    let mut last_copy = 0;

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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' {
            paren_stack.push(false);
            i += 1;
            continue;
        }
        if c == b')' {
            if paren_stack.len() > 1 {
                paren_stack.pop();
            }
            i += 1;
            continue;
        }
        if c == b':' {
            if let Some(top) = paren_stack.last_mut() {
                *top = true;
            }
            i += 1;
            continue;
        }
        let after_colon = paren_stack.last().copied().unwrap_or(false);
        // var(--prop) anywhere inside style query value or lhs
        if (c | 32) == b'v'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'a'
            && (bytes[i + 2] | 32) == b'r'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let mut j = i + 4;
            while j < len && is_css_space(bytes[j]) {
                j += 1;
            }
            if j + 1 < len && bytes[j] == b'-' && bytes[j + 1] == b'-' {
                let name_start = j;
                j += 2;
                while j < len && is_custom_prop_ident_byte(bytes[j]) {
                    j += 1;
                }
                if j - name_start > 2 {
                    let prop_name = &body[name_start..j];
                    if !prop_name.starts_with(full_prefix) {
                        out.push_str(&body[last_copy..name_start]);
                        out.push_str(full_prefix);
                        out.push_str(&prop_name[2..]);
                        last_copy = j;
                    }
                }
                i = j;
                continue;
            }
        }
        // Custom property name in declaration/boolean position (`--prop: ...` or `--prop`)
        if !after_colon && c == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            let prev = if i > 0 { bytes[i - 1] } else { 0 };
            if prev == 0 || is_css_space(prev) || prev == b'(' {
                let name_start = i;
                let mut j = i + 2;
                while j < len && is_custom_prop_ident_byte(bytes[j]) {
                    j += 1;
                }
                if j - name_start > 2 {
                    let prop_name = &body[name_start..j];
                    if !prop_name.starts_with(full_prefix) {
                        out.push_str(&body[last_copy..name_start]);
                        out.push_str(full_prefix);
                        out.push_str(&prop_name[2..]);
                        last_copy = j;
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    if last_copy < len {
        out.push_str(&body[last_copy..]);
    }
    out
}

/// Namespace both custom property declarations (`--x: ...`) and `var(--x)` references
/// inside a `@keyframes` raw block.
pub fn namespace_custom_properties_in_keyframes_block<'a>(
    raw_block: &'a str,
    full_prefix: &str,
) -> Cow<'a, str> {
    if !raw_block.contains("--") {
        return Cow::Borrowed(raw_block);
    }
    let bytes = raw_block.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut brace_depth: u32 = 0;
    let mut at_decl_start = false;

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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'{' {
            brace_depth += 1;
            at_decl_start = true;
            i += 1;
            continue;
        }
        if c == b'}' {
            if brace_depth > 0 {
                brace_depth -= 1;
            }
            at_decl_start = false;
            i += 1;
            continue;
        }
        if c == b';' && brace_depth > 0 {
            at_decl_start = true;
            i += 1;
            continue;
        }
        if brace_depth > 0 && at_decl_start {
            if is_css_space(c) {
                i += 1;
                continue;
            }
            at_decl_start = false;
            if c == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
                let name_start = i;
                let mut j = i + 2;
                while j < len && is_custom_prop_ident_byte(bytes[j]) {
                    j += 1;
                }
                let mut k = j;
                while k < len && is_css_space(bytes[k]) {
                    k += 1;
                }
                if j - name_start > 2 && k < len && bytes[k] == b':' {
                    let prop_name = &raw_block[name_start..j];
                    if !prop_name.starts_with(full_prefix) {
                        if out.is_empty() {
                            out.reserve(len + 16);
                        }
                        out.push_str(&raw_block[last_copy..name_start]);
                        out.push_str(full_prefix);
                        out.push_str(&prop_name[2..]);
                        last_copy = j;
                    }
                    i = k + 1;
                    continue;
                }
                i = j;
                continue;
            }
        }
        // Also rewrite var(--prop) anywhere inside the block.
        if (c | 32) == b'v'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'a'
            && (bytes[i + 2] | 32) == b'r'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let mut j = i + 4;
            while j < len && is_css_space(bytes[j]) {
                j += 1;
            }
            if j + 1 < len && bytes[j] == b'-' && bytes[j + 1] == b'-' {
                let name_start = j;
                j += 2;
                while j < len && is_custom_prop_ident_byte(bytes[j]) {
                    j += 1;
                }
                if j - name_start > 2 {
                    let prop_name = &raw_block[name_start..j];
                    if !prop_name.starts_with(full_prefix) {
                        if out.is_empty() {
                            out.reserve(len + 16);
                        }
                        out.push_str(&raw_block[last_copy..name_start]);
                        out.push_str(full_prefix);
                        out.push_str(&prop_name[2..]);
                        last_copy = j;
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(raw_block);
    }
    if last_copy < len {
        out.push_str(&raw_block[last_copy..]);
    }
    Cow::Owned(out)
}

fn is_root_subject_selector(single_selector: &str, html_class_token: &str) -> bool {
    let s = trim_css(single_selector);
    if s.is_empty() || (!s.contains(html_class_token) && !s.contains(":host")) {
        return false;
    }
    let bytes = s.as_bytes();
    let mut depth: u32 = 0;
    let mut quote: u8 = 0;
    let mut last_combinator_end = 0;
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' || c == b'[' {
            depth += 1;
            i += 1;
            continue;
        }
        if c == b')' || c == b']' {
            if depth > 0 {
                depth -= 1;
            }
            i += 1;
            continue;
        }
        if depth == 0 && (is_css_space(c) || c == b'>' || c == b'+' || c == b'~') {
            last_combinator_end = i + 1;
        }
        i += 1;
    }

    let subject = &s[last_combinator_end..];
    let sb = subject.as_bytes();
    let tok_bytes = html_class_token.as_bytes();
    let mut paren_depth: u32 = 0;
    let mut bracket_depth: u32 = 0;
    let mut sq: u8 = 0;
    let mut k = 0usize;
    while k < sb.len() {
        let c = sb[k];
        if sq != 0 {
            if c == b'\\' && k + 1 < sb.len() {
                k += 2;
                continue;
            }
            if c == sq {
                sq = 0;
            }
            k += 1;
            continue;
        }
        if c == b'\\' && k + 1 < sb.len() {
            k += 2;
            continue;
        }
        if c == b'"' || c == b'\'' {
            sq = c;
            k += 1;
            continue;
        }
        if bracket_depth > 0 {
            if c == b'[' {
                bracket_depth += 1;
            } else if c == b']' {
                bracket_depth -= 1;
            }
            k += 1;
            continue;
        }
        if c == b'[' {
            bracket_depth += 1;
            k += 1;
            continue;
        }
        if paren_depth > 0 {
            if c == b'(' {
                paren_depth += 1;
            } else if c == b')' {
                paren_depth -= 1;
            }
            k += 1;
            continue;
        }
        if c == b'(' {
            paren_depth += 1;
            k += 1;
            continue;
        }
        // Top-level `.vdom-html` class token (not followed by ident chars)
        if !tok_bytes.is_empty()
            && k + tok_bytes.len() <= sb.len()
            && &sb[k..k + tok_bytes.len()] == tok_bytes
        {
            let after_idx = k + tok_bytes.len();
            if after_idx >= sb.len() || !is_ident_char(sb[after_idx]) {
                return true;
            }
        }
        // Top-level `div:where(.vdom-html)` emitted by `remap_root_selector` for `html`
        if sb.len() - k >= 10 + tok_bytes.len() + 1
            && &sb[k..k + 10] == b"div:where("
            && &sb[k + 10..k + 10 + tok_bytes.len()] == tok_bytes
            && sb[k + 10 + tok_bytes.len()] == b')'
        {
            let prev_ok = k == 0 || !is_ident_char(sb[k - 1]);
            if prev_ok {
                return true;
            }
        }
        // Top-level `:host` pseudo-class (excludes `:host-context`)
        if c == b':' && k + 5 <= sb.len() && &sb[k..k + 5] == b":host" {
            let after_host = k + 5;
            if after_host >= sb.len() || !is_ident_char(sb[after_host]) {
                return true;
            }
        }
        k += 1;
    }
    false
}

pub struct RootSelectorClassification<'a> {
    pub all_root: bool,
    pub root_selectors: Vec<&'a str>,
}

pub fn classify_root_selectors<'a>(
    scoped_selector: &'a str,
    html_class_token: &str,
) -> RootSelectorClassification<'a> {
    if !scoped_selector.contains(html_class_token) && !scoped_selector.contains(":host") {
        return RootSelectorClassification {
            all_root: false,
            root_selectors: Vec::new(),
        };
    }
    if !scoped_selector.as_bytes().contains(&b',') {
        let sel = trim_css(scoped_selector);
        if !sel.is_empty() && is_root_subject_selector(sel, html_class_token) {
            return RootSelectorClassification {
                all_root: true,
                root_selectors: vec![sel],
            };
        }
        return RootSelectorClassification {
            all_root: false,
            root_selectors: Vec::new(),
        };
    }
    let parts = split_top_level_by_comma(scoped_selector);
    let mut root_selectors = Vec::new();
    for &part in &parts {
        let sel = trim_css(part);
        if !sel.is_empty() && is_root_subject_selector(sel, html_class_token) {
            root_selectors.push(sel);
        }
    }
    let all_root = !root_selectors.is_empty() && root_selectors.len() == parts.len();
    RootSelectorClassification {
        all_root,
        root_selectors,
    }
}

pub fn namespace_custom_property_name<'a>(property: &'a str, full_prefix: &str) -> Cow<'a, str> {
    let b = property.as_bytes();
    if b.len() < 2 || b[0] != b'-' || b[1] != b'-' {
        return Cow::Borrowed(property);
    }
    if property.starts_with(full_prefix) {
        return Cow::Borrowed(property);
    }
    let mut out = String::with_capacity(full_prefix.len() + property.len() - 2);
    out.push_str(full_prefix);
    out.push_str(&property[2..]);
    Cow::Owned(out)
}

pub fn namespace_custom_properties_in_value<'a>(
    value: &'a str,
    full_prefix: &str,
) -> Cow<'a, str> {
    if !value.contains("--") || !value.contains('(') {
        return Cow::Borrowed(value);
    }
    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if (c | 32) == b'v'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'a'
            && (bytes[i + 2] | 32) == b'r'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let mut j = i + 4;
            while j < len && is_css_space(bytes[j]) {
                j += 1;
            }
            if j + 1 < len && bytes[j] == b'-' && bytes[j + 1] == b'-' {
                let name_start = j;
                j += 2;
                while j < len && is_custom_prop_ident_byte(bytes[j]) {
                    j += 1;
                }
                if j - name_start > 2 {
                    let prop_name = &value[name_start..j];
                    if !prop_name.starts_with(full_prefix) {
                        if out.is_empty() {
                            out.reserve(len + 16);
                        }
                        out.push_str(&value[last_copy..name_start]);
                        out.push_str(full_prefix);
                        out.push_str(&prop_name[2..]);
                        last_copy = j;
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(value);
    }
    if last_copy < len {
        out.push_str(&value[last_copy..]);
    }
    Cow::Owned(out)
}

fn map_viewport_unit(unit: &str) -> Option<&'static str> {
    if unit.eq_ignore_ascii_case("vw")
        || unit.eq_ignore_ascii_case("dvw")
        || unit.eq_ignore_ascii_case("svw")
        || unit.eq_ignore_ascii_case("lvw")
    {
        Some("cqw")
    } else if unit.eq_ignore_ascii_case("vh")
        || unit.eq_ignore_ascii_case("dvh")
        || unit.eq_ignore_ascii_case("svh")
        || unit.eq_ignore_ascii_case("lvh")
    {
        Some("cqh")
    } else if unit.eq_ignore_ascii_case("vmin")
        || unit.eq_ignore_ascii_case("dvmin")
        || unit.eq_ignore_ascii_case("svmin")
        || unit.eq_ignore_ascii_case("lvmin")
    {
        Some("cqmin")
    } else if unit.eq_ignore_ascii_case("vmax")
        || unit.eq_ignore_ascii_case("dvmax")
        || unit.eq_ignore_ascii_case("svmax")
        || unit.eq_ignore_ascii_case("lvmax")
    {
        Some("cqmax")
    } else if unit.eq_ignore_ascii_case("vi")
        || unit.eq_ignore_ascii_case("svi")
        || unit.eq_ignore_ascii_case("lvi")
        || unit.eq_ignore_ascii_case("dvi")
    {
        Some("cqi")
    } else if unit.eq_ignore_ascii_case("vb")
        || unit.eq_ignore_ascii_case("svb")
        || unit.eq_ignore_ascii_case("lvb")
        || unit.eq_ignore_ascii_case("dvb")
    {
        Some("cqb")
    } else {
        None
    }
}

#[inline]
fn has_viewport_unit_hint(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if (bytes[i] | 32) == b'v' {
            let next = bytes[i + 1] | 32;
            if next == b'w' || next == b'h' || next == b'm' || next == b'i' || next == b'b' {
                return true;
            }
        }
        i += 1;
    }
    false
}

pub fn scope_viewport_units_in_value(value: &str) -> Cow<'_, str> {
    let bytes = value.as_bytes();
    if !has_viewport_unit_hint(bytes) {
        return Cow::Borrowed(value);
    }
    let len = bytes.len();
    let mut out = String::new();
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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        // Skip url(...)
        if (c | 32) == b'u'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'r'
            && (bytes[i + 2] | 32) == b'l'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            i = skip_url_func(bytes, i + 4);
            continue;
        }

        let is_digit = c.is_ascii_digit();
        let is_leading_dot = c == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit();
        if is_digit || is_leading_dot {
            let prev_code = if i > 0 { bytes[i - 1] } else { 0 };
            let part_of_ident = is_alnum_or_underscore(prev_code)
                || (prev_code == b'-' && i > 1 && is_ident_char(bytes[i - 2]));
            if !part_of_ident {
                let mut j = scan_css_number(bytes, i, is_digit);
                let unit_start = j;
                while j < len && is_ascii_alpha(bytes[j]) {
                    j += 1;
                }
                if j > unit_start && (j >= len || !is_ident_char(bytes[j])) {
                    if let Some(mapped) = map_viewport_unit(&value[unit_start..j]) {
                        if out.is_empty() {
                            out.reserve(len + 8);
                        }
                        out.push_str(&value[last_copy..unit_start]);
                        out.push_str(mapped);
                        last_copy = j;
                        i = j;
                        continue;
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(value);
    }
    if last_copy < len {
        out.push_str(&value[last_copy..]);
    }
    Cow::Owned(out)
}

#[inline]
fn skip_url_func(bytes: &[u8], start: usize) -> usize {
    let len = bytes.len();
    let mut j = start;
    let mut url_quote: u8 = 0;
    let mut depth: u32 = 1;
    while j < len && depth > 0 {
        let uc = bytes[j];
        if url_quote != 0 {
            if uc == b'\\' && j + 1 < len {
                j += 2;
                continue;
            }
            if uc == url_quote {
                url_quote = 0;
            }
        } else if uc == b'"' || uc == b'\'' {
            url_quote = uc;
        } else if uc == b'(' {
            depth += 1;
        } else if uc == b')' {
            depth -= 1;
        }
        j += 1;
    }
    j
}

#[inline]
fn scan_css_number(bytes: &[u8], start: usize, is_digit: bool) -> usize {
    let len = bytes.len();
    let mut j = start;
    if is_digit {
        while j < len && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j + 1 < len && bytes[j] == b'.' && bytes[j + 1].is_ascii_digit() {
            j += 1;
            while j < len && bytes[j].is_ascii_digit() {
                j += 1;
            }
        }
    } else {
        j += 1;
        while j < len && bytes[j].is_ascii_digit() {
            j += 1;
        }
    }
    // Optional scientific notation exponent.
    if j < len && (bytes[j] | 32) == b'e' {
        let mut k = j + 1;
        if k < len && (bytes[k] == b'+' || bytes[k] == b'-') {
            k += 1;
        }
        if k < len && bytes[k].is_ascii_digit() {
            while k < len && bytes[k].is_ascii_digit() {
                k += 1;
            }
            j = k;
        }
    }
    j
}

#[inline]
pub fn has_rem_hint(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i + 2 < bytes.len() {
        if (bytes[i] | 32) == b'r'
            && (bytes[i + 1] | 32) == b'e'
            && (bytes[i + 2] | 32) == b'm'
        {
            return true;
        }
        i += 1;
    }
    false
}

pub fn scope_rem_units_in_value<'a>(value: &'a str, rem_base: &str) -> Cow<'a, str> {
    let bytes = value.as_bytes();
    if !has_rem_hint(bytes) {
        return Cow::Borrowed(value);
    }
    let len = bytes.len();
    let mut out = String::new();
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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        // Skip url(...)
        if (c | 32) == b'u'
            && i + 3 < len
            && (bytes[i + 1] | 32) == b'r'
            && (bytes[i + 2] | 32) == b'l'
            && bytes[i + 3] == b'('
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            i = skip_url_func(bytes, i + 4);
            continue;
        }

        let is_sign = c == b'-' || c == b'+';
        let num_start = i;
        let mut num_digit_pos = i;
        if is_sign {
            let prev_code = if i > 0 { bytes[i - 1] } else { 0 };
            if is_ident_char(prev_code) || prev_code == b')' {
                i += 1;
                continue;
            }
            num_digit_pos = i + 1;
            if num_digit_pos >= len {
                i += 1;
                continue;
            }
        }
        let dc0 = bytes[num_digit_pos];
        let is_digit = dc0.is_ascii_digit();
        let is_leading_dot =
            dc0 == b'.' && num_digit_pos + 1 < len && bytes[num_digit_pos + 1].is_ascii_digit();

        if is_digit || is_leading_dot {
            let prev_code = if num_start > 0 { bytes[num_start - 1] } else { 0 };
            let part_of_ident = is_alnum_or_underscore(prev_code)
                || (prev_code == b'-' && num_start > 1 && is_ident_char(bytes[num_start - 2]));
            if !part_of_ident {
                let mut j = scan_css_number(bytes, num_digit_pos, is_digit);
                let unit_start = j;
                while j < len && is_ascii_alpha(bytes[j]) {
                    j += 1;
                }
                if j - unit_start == 3
                    && (bytes[unit_start] | 32) == b'r'
                    && (bytes[unit_start + 1] | 32) == b'e'
                    && (bytes[unit_start + 2] | 32) == b'm'
                    && (j >= len || !is_ident_char(bytes[j]))
                {
                    if out.is_empty() {
                        out.reserve(len + 32);
                    }
                    out.push_str(&value[last_copy..num_start]);
                    out.push_str("calc(");
                    out.push_str(&value[num_start..unit_start]);
                    out.push_str(" * ");
                    out.push_str(rem_base);
                    out.push(')');
                    last_copy = j;
                    i = j;
                    continue;
                }
                i = j;
                continue;
            }
        }

        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(value);
    }
    if last_copy < len {
        out.push_str(&value[last_copy..]);
    }
    Cow::Owned(out)
}

fn format_px_number(px: f64) -> String {
    let rounded = (px * 10000.0).round() / 10000.0;
    // Match JS `${rounded}px` (no trailing `.0` for integers, up to 4 decimal places).
    let normalized = if rounded == 0.0 { 0.0 } else { rounded };
    if normalized.fract() == 0.0 {
        let v = normalized as i64;
        let mut buf = [0u8; 24];
        let mut pos = 22usize;
        buf[22] = b'p';
        buf[23] = b'x';
        let neg = v < 0;
        let mut n = v.unsigned_abs();
        if n == 0 {
            pos -= 1;
            buf[pos] = b'0';
        } else {
            while n > 0 {
                pos -= 1;
                buf[pos] = b'0' + (n % 10) as u8;
                n /= 10;
            }
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
        // SAFETY: buf[pos..24] contains only ASCII digits, optional '-', and "px".
        unsafe { std::str::from_utf8_unchecked(&buf[pos..24]) }.to_owned()
    } else if normalized.abs() < 1e9 {
        let neg = normalized < 0.0;
        let scaled = (normalized.abs() * 10000.0 + 0.5) as u64;
        let mut int_part = scaled / 10000;
        let mut frac = scaled % 10000;
        let mut buf = [0u8; 32];
        let mut pos = 30usize;
        buf[30] = b'p';
        buf[31] = b'x';
        if frac != 0 {
            let mut digits = 4usize;
            while frac % 10 == 0 {
                frac /= 10;
                digits -= 1;
            }
            for _ in 0..digits {
                pos -= 1;
                buf[pos] = b'0' + (frac % 10) as u8;
                frac /= 10;
            }
            pos -= 1;
            buf[pos] = b'.';
        }
        if int_part == 0 {
            pos -= 1;
            buf[pos] = b'0';
        } else {
            while int_part > 0 {
                pos -= 1;
                buf[pos] = b'0' + (int_part % 10) as u8;
                int_part /= 10;
            }
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
        // SAFETY: buf[pos..32] contains only ASCII digits, optional '-' and '.', and "px".
        unsafe { std::str::from_utf8_unchecked(&buf[pos..32]) }.to_owned()
    } else {
        let mut s = format!("{:.4}", normalized);
        let new_len = s.trim_end_matches('0').trim_end_matches('.').len();
        s.truncate(new_len);
        s.push_str("px");
        s
    }
}

fn root_font_size_keyword(lower: &str) -> Option<&'static str> {
    match lower {
        "xx-small" => Some("9px"),
        "x-small" => Some("10px"),
        "small" => Some("13px"),
        "medium" | "initial" | "unset" | "revert" | "revert-layer" => Some("16px"),
        "large" => Some("18px"),
        "x-large" => Some("24px"),
        "xx-large" => Some("32px"),
        "xxx-large" => Some("48px"),
        _ => None,
    }
}

fn parse_signed_number_prefix(s: &str) -> Option<(f64, &str)> {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let digit_start = i;
    while i < len && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let has_int = i > digit_start;
    let mut has_frac = false;
    if i < len && bytes[i] == b'.' {
        let frac_start = i + 1;
        let mut k = frac_start;
        while k < len && bytes[k].is_ascii_digit() {
            k += 1;
        }
        if k > frac_start {
            has_frac = true;
            i = k;
        }
    }
    if !has_int && !has_frac {
        return None;
    }
    let num = s[..i].parse::<f64>().ok()?;
    if !num.is_finite() {
        return None;
    }
    Some((num, &s[i..]))
}

fn resolve_root_relative_units_in_math_expr(value: &str) -> Cow<'_, str> {
    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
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
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }

        let is_digit = c.is_ascii_digit();
        let is_leading_dot = c == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit();
        if is_digit || is_leading_dot {
            let prev_code = if i > 0 { bytes[i - 1] } else { 0 };
            let part_of_ident = is_alnum_or_underscore(prev_code)
                || (prev_code == b'-' && i > 1 && is_ident_char(bytes[i - 2]));
            if !part_of_ident {
                let mut j = scan_css_number(bytes, i, is_digit);
                let unit_start = j;
                if j < len && bytes[j] == b'%' {
                    if let Ok(num) = value[i..unit_start].parse::<f64>() {
                        if num.is_finite() {
                            if out.is_empty() {
                                out.reserve(len + 16);
                            }
                            out.push_str(&value[last_copy..i]);
                            out.push_str(&format_px_number((num / 100.0) * 16.0));
                            last_copy = j + 1;
                        }
                    }
                    i = j + 1;
                    continue;
                }
                while j < len && is_ascii_alpha(bytes[j]) {
                    j += 1;
                }
                if j > unit_start && (j >= len || !is_ident_char(bytes[j])) {
                    let unit = &value[unit_start..j];
                    if unit.eq_ignore_ascii_case("em") || unit.eq_ignore_ascii_case("rem") {
                        if let Ok(num) = value[i..unit_start].parse::<f64>() {
                            if num.is_finite() {
                                if out.is_empty() {
                                    out.reserve(len + 16);
                                }
                                out.push_str(&value[last_copy..i]);
                                out.push_str(&format_px_number(num * 16.0));
                                last_copy = j;
                            }
                        }
                    }
                }
                i = j;
                continue;
            }
        }

        i += 1;
    }

    if out.is_empty() && last_copy == 0 {
        return Cow::Borrowed(value);
    }
    if last_copy < len {
        out.push_str(&value[last_copy..]);
    }
    Cow::Owned(out)
}

pub fn resolve_root_font_size_for_rem(raw_value: &str) -> Option<String> {
    let trimmed = trim_css(raw_value);
    if trimmed.is_empty() {
        return None;
    }
    let b0 = trimmed.as_bytes()[0];
    let lower: Option<Cow<'_, str>> = if !b0.is_ascii_digit() && b0 != b'.' {
        let l: Cow<'_, str> = if trimmed.bytes().any(|b| b.is_ascii_uppercase()) {
            Cow::Owned(trimmed.to_ascii_lowercase())
        } else {
            Cow::Borrowed(trimmed)
        };
        if let Some(kw) = root_font_size_keyword(&l) {
            return Some(kw.to_string());
        }
        if matches!(l.as_ref(), "inherit" | "smaller" | "larger") || l.contains("var(") {
            return None;
        }
        Some(l)
    } else {
        if trimmed.len() >= 5 {
            let b = trimmed.as_bytes();
            let mut i = 3usize;
            while i < b.len() {
                let Some(rel) = b[i..].iter().position(|&c| c == b'(') else {
                    break;
                };
                let pos = i + rel;
                if (b[pos - 3] | 32) == b'v'
                    && (b[pos - 2] | 32) == b'a'
                    && (b[pos - 1] | 32) == b'r'
                {
                    return None;
                }
                i = pos + 1;
            }
        }
        None
    };
    if let Some((num, unit)) = parse_signed_number_prefix(trimmed) {
        if unit == "%" {
            return if num >= 0.0 {
                Some(format_px_number((num / 100.0) * 16.0))
            } else {
                None
            };
        }
        if unit.eq_ignore_ascii_case("em") || unit.eq_ignore_ascii_case("rem") {
            return if num >= 0.0 {
                Some(format_px_number(num * 16.0))
            } else {
                None
            };
        }
    }
    if let Some(ref lower) = lower {
        if lower.starts_with("calc(")
            || lower.starts_with("min(")
            || lower.starts_with("max(")
            || lower.starts_with("clamp(")
        {
            return Some(resolve_root_relative_units_in_math_expr(trimmed).into_owned());
        }
    }
    if has_rem_hint(trimmed.as_bytes()) {
        return Some(scope_rem_units_in_value(trimmed, "16px").into_owned());
    }
    Some(trimmed.to_string())
}

#[inline]
fn is_font_size_unit(u: &str) -> bool {
    match u.len() {
        1 => u == "%" || u.eq_ignore_ascii_case("q"),
        2 => {
            u.eq_ignore_ascii_case("px")
                || u.eq_ignore_ascii_case("em")
                || u.eq_ignore_ascii_case("pt")
                || u.eq_ignore_ascii_case("pc")
                || u.eq_ignore_ascii_case("in")
                || u.eq_ignore_ascii_case("cm")
                || u.eq_ignore_ascii_case("mm")
                || u.eq_ignore_ascii_case("vw")
                || u.eq_ignore_ascii_case("vh")
        }
        3 => {
            u.eq_ignore_ascii_case("rem")
                || u.eq_ignore_ascii_case("dvw")
                || u.eq_ignore_ascii_case("dvh")
                || u.eq_ignore_ascii_case("svw")
                || u.eq_ignore_ascii_case("svh")
                || u.eq_ignore_ascii_case("lvw")
                || u.eq_ignore_ascii_case("lvh")
                || u.eq_ignore_ascii_case("cqw")
                || u.eq_ignore_ascii_case("cqh")
                || u.eq_ignore_ascii_case("cqi")
                || u.eq_ignore_ascii_case("cqb")
        }
        4 => u.eq_ignore_ascii_case("vmin") || u.eq_ignore_ascii_case("vmax"),
        5 => u.eq_ignore_ascii_case("cqmin") || u.eq_ignore_ascii_case("cqmax"),
        _ => false,
    }
}

pub fn extract_font_size_from_shorthand(shorthand: &str) -> Option<&str> {
    for raw in shorthand.split_whitespace() {
        if raw.is_empty() {
            continue;
        }
        let candidate = match raw.find('/') {
            Some(idx) => &raw[..idx],
            None => raw,
        };
        if is_font_size_keyword(candidate) {
            return Some(candidate);
        }
        if let Some((_, unit)) = parse_signed_number_prefix(candidate) {
            if is_font_size_unit(unit) {
                return Some(candidate);
            }
        }
    }
    None
}

#[inline]
fn is_animation_keyword(tok: &str) -> bool {
    let b = tok.as_bytes();
    match b.len() {
        4 => {
            tok.eq_ignore_ascii_case("none")
                || tok.eq_ignore_ascii_case("both")
                || tok.eq_ignore_ascii_case("ease")
        }
        5 => tok.eq_ignore_ascii_case("unset"),
        6 => {
            tok.eq_ignore_ascii_case("normal")
                || tok.eq_ignore_ascii_case("paused")
                || tok.eq_ignore_ascii_case("linear")
                || tok.eq_ignore_ascii_case("revert")
        }
        7 => {
            tok.eq_ignore_ascii_case("initial")
                || tok.eq_ignore_ascii_case("inherit")
                || tok.eq_ignore_ascii_case("reverse")
                || tok.eq_ignore_ascii_case("running")
                || tok.eq_ignore_ascii_case("ease-in")
        }
        8 => {
            tok.eq_ignore_ascii_case("forwards")
                || tok.eq_ignore_ascii_case("infinite")
                || tok.eq_ignore_ascii_case("ease-out")
                || tok.eq_ignore_ascii_case("step-end")
        }
        9 => tok.eq_ignore_ascii_case("alternate") || tok.eq_ignore_ascii_case("backwards"),
        10 => tok.eq_ignore_ascii_case("step-start"),
        11 => tok.eq_ignore_ascii_case("ease-in-out"),
        17 => tok.eq_ignore_ascii_case("alternate-reverse"),
        _ => false,
    }
}

/// Returns true when a `@keyframes` name contains unescaped whitespace or CSS
/// delimiter characters and must be emitted as a quoted `<string>`.
pub fn needs_keyframe_quotes(name: &str) -> bool {
    let bytes = name.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if is_css_space(b)
            || matches!(
                b,
                b',' | b';' | b'(' | b')' | b'{' | b'}' | b':' | b'"' | b'\''
            )
        {
            return true;
        }
        i += 1;
    }
    false
}

pub fn rewrite_animation_value<'a>(
    value: &'a str,
    keyframe_map: &HashMap<String, String>,
) -> Cow<'a, str> {
    if keyframe_map.is_empty() {
        return Cow::Borrowed(value);
    }
    let items = split_top_level_by_comma(value);
    let mut changed = false;
    let mut out = String::new();
    for (item_idx, item) in items.iter().enumerate() {
        let trimmed = trim_css(item);
        let bytes = trimmed.as_bytes();
        let len = bytes.len();
        let mut start = 0;
        let mut depth: u32 = 0;
        let mut quote: u8 = 0;
        let mut i = 0;
        let mut item_changed = false;
        let mut item_last = 0;
        while i <= len {
            let c = if i < len { bytes[i] } else { b' ' };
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
            if c == b'(' {
                depth += 1;
                i += 1;
                continue;
            }
            if c == b')' && depth > 0 {
                depth -= 1;
                i += 1;
                continue;
            }
            if depth == 0 && is_css_space(c) {
                if i > start {
                    let tok = &trimmed[start..i];
                    if !is_animation_keyword(tok) {
                        let unquoted = unquote_font_family(tok);
                        if let Some(mapped) = keyframe_map.get(unquoted) {
                            if !changed {
                                changed = true;
                                out.reserve(value.len() + 32);
                                for prev in &items[..item_idx] {
                                    out.push_str(trim_css(prev));
                                    out.push_str(", ");
                                }
                            } else if !item_changed {
                                out.push_str(", ");
                            }
                            item_changed = true;
                            out.push_str(&trimmed[item_last..start]);
                            let needs_quote = tok.len() >= 2
                                && matches!(tok.as_bytes()[0], b'"' | b'\'')
                                && tok.as_bytes()[tok.len() - 1] == tok.as_bytes()[0]
                                && needs_keyframe_quotes(mapped);
                            if needs_quote {
                                out.push('"');
                                out.push_str(mapped);
                                out.push('"');
                            } else {
                                out.push_str(mapped);
                            }
                            item_last = i;
                        }
                    }
                }
                start = i + 1;
            }
            i += 1;
        }
        if changed {
            if !item_changed {
                if item_idx > 0 {
                    out.push_str(", ");
                }
                out.push_str(trimmed);
            } else {
                out.push_str(&trimmed[item_last..]);
            }
        }
    }
    if changed {
        Cow::Owned(out)
    } else {
        Cow::Borrowed(value)
    }
}

pub fn rewrite_font_family_value<'a>(
    value: &'a str,
    font_map: &HashMap<String, String>,
) -> Cow<'a, str> {
    if font_map.is_empty() {
        return Cow::Borrowed(value);
    }
    let parts = split_top_level_by_comma(value);
    let mut changed = false;
    let mut out = String::new();
    let mut key_buf = String::new();
    let mut stack_buf = [0u8; 64];
    for (idx, part) in parts.iter().enumerate() {
        let trimmed = trim_css(part);
        let is_var = trimmed.len() >= 4 && trimmed.as_bytes()[..4].eq_ignore_ascii_case(b"var(");
        let mapped = if is_var {
            None
        } else {
            let raw = unquote_font_family(trimmed);
            let rb = raw.as_bytes();
            if !rb.iter().any(|b| b.is_ascii_uppercase()) {
                font_map.get(raw)
            } else if rb.len() <= stack_buf.len() && rb.is_ascii() {
                for (dst, &src) in stack_buf[..rb.len()].iter_mut().zip(rb) {
                    *dst = src.to_ascii_lowercase();
                }
                let key = std::str::from_utf8(&stack_buf[..rb.len()]).unwrap();
                font_map.get(key)
            } else {
                key_buf.clear();
                key_buf.push_str(raw);
                key_buf.make_ascii_lowercase();
                font_map.get(key_buf.as_str())
            }
        };
        if let Some(m) = mapped {
            if !changed {
                changed = true;
                out.reserve(value.len() + 32);
                for prev in &parts[..idx] {
                    out.push_str(trim_css(prev));
                    out.push_str(", ");
                }
            } else {
                out.push_str(", ");
            }
            out.push('"');
            out.push_str(m);
            out.push('"');
        } else if changed {
            out.push_str(", ");
            out.push_str(trimmed);
        }
    }
    if changed {
        Cow::Owned(out)
    } else {
        Cow::Borrowed(value)
    }
}

#[inline]
fn starts_with_ascii_ignore_case(s: &str, prefix_lower: &[u8]) -> bool {
    let b = s.as_bytes();
    b.len() >= prefix_lower.len() && match_ascii_lower_at(b, 0, prefix_lower)
}

fn is_font_size_keyword(tok: &str) -> bool {
    match tok.len() {
        5 => tok.eq_ignore_ascii_case("small") || tok.eq_ignore_ascii_case("large"),
        6 => tok.eq_ignore_ascii_case("medium") || tok.eq_ignore_ascii_case("larger"),
        7 => {
            tok.eq_ignore_ascii_case("x-small")
                || tok.eq_ignore_ascii_case("x-large")
                || tok.eq_ignore_ascii_case("smaller")
        }
        8 => tok.eq_ignore_ascii_case("xx-small") || tok.eq_ignore_ascii_case("xx-large"),
        9 => tok.eq_ignore_ascii_case("xxx-large"),
        _ => false,
    }
}

pub fn rewrite_font_shorthand_value<'a>(
    value: &'a str,
    font_map: &HashMap<String, String>,
) -> Cow<'a, str> {
    if font_map.is_empty() {
        return Cow::Borrowed(value);
    }
    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut size_end: Option<usize> = None;

    while i < len {
        while i < len && is_css_space(bytes[i]) {
            i += 1;
        }
        if i >= len {
            break;
        }
        let start = i;
        let mut paren: u32 = 0;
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
            if c == b'"' || c == b'\'' {
                quote = c;
                i += 1;
                continue;
            }
            if c == b'(' {
                paren += 1;
                i += 1;
                continue;
            }
            if c == b')' && paren > 0 {
                paren -= 1;
                i += 1;
                continue;
            }
            if paren == 0 && (is_css_space(c) || c == b'/') {
                break;
            }
            i += 1;
        }
        let token = &value[start..i];
        let tb = token.as_bytes();
        // A bare unitless number (e.g. `400`, `700`) is `font-weight`, not `font-size`.
        let has_numeric_size = if !tb.is_empty()
            && (tb[0].is_ascii_digit()
                || (tb[0] == b'.' && tb.len() > 1 && tb[1].is_ascii_digit()))
        {
            let mut k = 0;
            while k < tb.len() && (tb[k].is_ascii_digit() || tb[k] == b'.') {
                k += 1;
            }
            k < tb.len() && (tb[k].is_ascii_alphabetic() || tb[k] == b'%')
        } else {
            false
        };
        let is_size = !tb.is_empty()
            && (has_numeric_size
                || is_font_size_keyword(token)
                || starts_with_ascii_ignore_case(token, b"calc(")
                || starts_with_ascii_ignore_case(token, b"clamp(")
                || starts_with_ascii_ignore_case(token, b"min(")
                || starts_with_ascii_ignore_case(token, b"max(")
                || starts_with_ascii_ignore_case(token, b"var("));
        if is_size {
            let mut after = i;
            while after < len && is_css_space(bytes[after]) {
                after += 1;
            }
            if after < len && bytes[after] == b'/' {
                after += 1;
                while after < len && is_css_space(bytes[after]) {
                    after += 1;
                }
                let mut lh_paren: u32 = 0;
                while after < len {
                    let lc = bytes[after];
                    if lc == b'(' {
                        lh_paren += 1;
                    } else if lc == b')' && lh_paren > 0 {
                        lh_paren -= 1;
                    } else if lh_paren == 0 && is_css_space(lc) {
                        break;
                    }
                    after += 1;
                }
            }
            size_end = Some(after);
            break;
        }
        if i < len && bytes[i] == b'/' {
            i += 1;
        }
    }

    let Some(se) = size_end else {
        return Cow::Borrowed(value);
    };
    if se >= len {
        return Cow::Borrowed(value);
    }
    let prefix = &value[..se];
    let family_part = trim_css(&value[se..]);
    if family_part.is_empty() {
        return Cow::Borrowed(value);
    }
    match rewrite_font_family_value(family_part, font_map) {
        Cow::Borrowed(_) => Cow::Borrowed(value),
        Cow::Owned(rewritten) => {
            let mut out = String::with_capacity(prefix.len() + 1 + rewritten.len());
            out.push_str(prefix);
            out.push(' ');
            out.push_str(&rewritten);
            Cow::Owned(out)
        }
    }
}
