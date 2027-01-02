//! Fast HTML and CSS subresource discovery with URL resolution and deduplication.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use url::Url;

use crate::wire::{ENTRY_CSS, ENTRY_FONT, ENTRY_ICON, ENTRY_JS, FLAG_CSS, FLAG_FONTS, FLAG_ICONS, FLAG_JS};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewportHints {
    pub width: u32,
    pub height: u32,
    pub dpr: f32,
    pub screen_width: u32,
    pub screen_height: u32,
}

impl Default for ViewportHints {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 720,
            dpr: 1.0,
            screen_width: 1280,
            screen_height: 720,
        }
    }
}

/// Parse requester viewport dimensions, screen resolution & DPR from encrypted Page Bundle
/// request headers (`x-stomp-viewport: <w>x<h>;dpr=<dpr>;sw=<sw>;sh=<sh>`, `x-stomp-screen`,
/// `Sec-CH-Viewport-Width`, `Sec-CH-Viewport-Height`, `Sec-CH-DPR`).
fn ascii_lower_cow(s: &str) -> std::borrow::Cow<'_, str> {
    if s.bytes().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(s.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

pub fn parse_viewport_hints(headers: &[(String, String)]) -> ViewportHints {
    let mut hints = ViewportHints::default();
    let mut explicit_sw = false;
    let mut explicit_sh = false;
    for (k, v) in headers {
        if k.len() == 16 && k.eq_ignore_ascii_case("x-stomp-viewport") {
            let trimmed = v.trim();
            for part in trimmed.split(';') {
                let p = part.trim();
                if let Some(dpr_str) = p
                    .strip_prefix("dpr=")
                    .or_else(|| p.strip_prefix("DPR="))
                {
                    if let Ok(d) = dpr_str.trim().parse::<f32>() {
                        if d.is_finite() && d > 0.0 && d <= 8.0 {
                            hints.dpr = d;
                        }
                    }
                } else if let Some(sw_str) = p
                    .strip_prefix("sw=")
                    .or_else(|| p.strip_prefix("SW="))
                {
                    if let Ok(sw) = sw_str.trim().parse::<u32>() {
                        if (100..=16384).contains(&sw) {
                            hints.screen_width = sw;
                            explicit_sw = true;
                        }
                    }
                } else if let Some(sh_str) = p
                    .strip_prefix("sh=")
                    .or_else(|| p.strip_prefix("SH="))
                {
                    if let Ok(sh) = sh_str.trim().parse::<u32>() {
                        if (100..=16384).contains(&sh) {
                            hints.screen_height = sh;
                            explicit_sh = true;
                        }
                    }
                } else if let Some((w_str, h_str)) = p.split_once('x').or_else(|| p.split_once('X')) {
                    if let (Ok(w), Ok(h)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) {
                        if (100..=16384).contains(&w) && (100..=16384).contains(&h) {
                            hints.width = w;
                            hints.height = h;
                            if !explicit_sw {
                                hints.screen_width = w;
                            }
                            if !explicit_sh {
                                hints.screen_height = h;
                            }
                        }
                    }
                }
            }
        } else if k.len() == 14 && k.eq_ignore_ascii_case("x-stomp-screen") {
            if let Some((w_str, h_str)) = v.trim().split_once('x').or_else(|| v.trim().split_once('X')) {
                if let (Ok(sw), Ok(sh)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) {
                    if (100..=16384).contains(&sw) && (100..=16384).contains(&sh) {
                        hints.screen_width = sw;
                        hints.screen_height = sh;
                        explicit_sw = true;
                        explicit_sh = true;
                    }
                }
            }
        } else if k.len() == 21 && k.eq_ignore_ascii_case("sec-ch-viewport-width") {
            if let Ok(w) = v.trim().parse::<u32>() {
                if (100..=16384).contains(&w) {
                    hints.width = w;
                    if !explicit_sw {
                        hints.screen_width = w;
                    }
                }
            }
        } else if k.len() == 22 && k.eq_ignore_ascii_case("sec-ch-viewport-height") {
            if let Ok(h) = v.trim().parse::<u32>() {
                if (100..=16384).contains(&h) {
                    hints.height = h;
                    if !explicit_sh {
                        hints.screen_height = h;
                    }
                }
            }
        } else if (k.len() == 10 && k.eq_ignore_ascii_case("sec-ch-dpr"))
            || (k.len() == 3 && k.eq_ignore_ascii_case("dpr"))
        {
            if let Ok(d) = v.trim().parse::<f32>() {
                if d.is_finite() && d > 0.0 && d <= 8.0 {
                    hints.dpr = d;
                }
            }
        }
    }
    hints
}

/// Extract preferred color scheme (`"dark"` or `"light"`) from Client Hints headers.
pub fn parse_color_scheme_hint(headers: &[(String, String)]) -> Option<&'static str> {
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("sec-ch-prefers-color-scheme") {
            let trimmed = v.trim();
            if trimmed.eq_ignore_ascii_case("dark") {
                return Some("dark");
            }
            if trimmed.eq_ignore_ascii_case("light") {
                return Some("light");
            }
        }
    }
    None
}

/// Parse an HTML5 `srcset` attribute into `(url, width_opt, density_opt)` candidates,
/// preserving commas inside URLs (e.g. `/cdn-cgi/image/w=800,q=80/https://example.com/a.jpg 800w`).
fn parse_srcset_candidates(srcset: &str) -> Vec<(&str, Option<f32>, Option<f32>)> {
    let bytes = srcset.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut out = Vec::with_capacity(4);

    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b',') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let url_start = i;
        while i < len && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let raw_url = &srcset[url_start..i];
        if raw_url.ends_with(',') {
            let trimmed = raw_url.trim_end_matches(',');
            if !trimmed.is_empty() {
                out.push((trimmed, None, Some(1.0)));
            }
            continue;
        }
        if raw_url.is_empty() {
            continue;
        }
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let desc_start = i;
        let mut paren_depth = 0usize;
        while i < len {
            let b = bytes[i];
            if b == b'(' {
                paren_depth += 1;
            } else if b == b')' && paren_depth > 0 {
                paren_depth -= 1;
            } else if b == b',' && paren_depth == 0 {
                break;
            }
            i += 1;
        }
        let desc = srcset[desc_start..i].trim();
        if i < len && bytes[i] == b',' {
            i += 1;
        }
        let mut w_opt = None;
        let mut x_opt = None;
        if !desc.is_empty() {
            let db = desc.as_bytes();
            let first_end = db
                .iter()
                .position(|b| b.is_ascii_whitespace())
                .unwrap_or(db.len());
            let first = &desc[..first_end];
            if first.len() > 1 {
                let last = first.as_bytes()[first.len() - 1];
                if last == b'w' || last == b'W' {
                    w_opt = parse_positive_desc_f32(&first[..first.len() - 1]);
                } else if last == b'x' || last == b'X' {
                    x_opt = parse_positive_desc_f32(&first[..first.len() - 1]);
                }
            }
        }
        if w_opt.is_none() && x_opt.is_none() {
            x_opt = Some(1.0);
        }
        out.push((raw_url, w_opt, x_opt));
    }
    out
}

#[inline]
fn parse_positive_desc_f32(s: &str) -> Option<f32> {
    let b = s.as_bytes();
    if !b.is_empty() && b.len() <= 7 {
        let mut n = 0u32;
        let mut all_digits = true;
        for &ch in b {
            if ch.is_ascii_digit() {
                n = n * 10 + (ch - b'0') as u32;
            } else {
                all_digits = false;
                break;
            }
        }
        if all_digits {
            return (n > 0).then_some(n as f32);
        }
    }
    s.parse::<f32>().ok().filter(|&v| v > 0.0)
}

fn parse_pos_f32_finite(s: &str) -> Option<f32> {
    let b = s.as_bytes();
    if !b.is_empty() && b.len() <= 7 {
        let mut n = 0u32;
        let mut all_digits = true;
        for &ch in b {
            if ch.is_ascii_digit() {
                n = n * 10 + (ch - b'0') as u32;
            } else {
                all_digits = false;
                break;
            }
        }
        if all_digits {
            return (n > 0).then_some(n as f32);
        }
    }
    s.parse::<f32>().ok().filter(|&v| v.is_finite() && v > 0.0)
}

fn parse_css_length_px(raw: &str, viewport: ViewportHints) -> Option<f32> {
    let s = ascii_lower_cow(raw.trim_ascii());
    if s.is_empty() {
        return None;
    }
    let vw = viewport.width as f32;
    if let Some(inner) = s.strip_prefix("calc(").and_then(|t| t.strip_suffix(')')) {
        // Handle simple `calc(100vw - 32px)` / `calc(50vw + 16px)` expressions.
        if let Some((lhs, rhs)) = inner.split_once(" - ") {
            if let (Some(a), Some(b)) = (parse_css_length_px(lhs, viewport), parse_css_length_px(rhs, viewport)) {
                return Some((a - b).max(1.0));
            }
        } else if let Some((lhs, rhs)) = inner.split_once(" + ") {
            if let (Some(a), Some(b)) = (parse_css_length_px(lhs, viewport), parse_css_length_px(rhs, viewport)) {
                return Some((a + b).max(1.0));
            }
        }
        return None;
    }
    if let Some(num) = s.strip_suffix("px") {
        return parse_pos_f32_finite(num.trim_ascii());
    }
    if let Some(num) = s.strip_suffix("vw") {
        return parse_pos_f32_finite(num.trim_ascii()).map(|v| (v * vw / 100.0).max(1.0));
    }
    if let Some(num) = s.strip_suffix("rem").or_else(|| s.strip_suffix("em")) {
        return parse_pos_f32_finite(num.trim_ascii()).map(|v| (v * 16.0).max(1.0));
    }
    None
}

fn split_trailing_sizes_length(item: &str) -> Option<usize> {
    if item.ends_with(')') {
        // Walk balanced parens backward so trailing calc(...), min(...), max(...), clamp(...)
        // are kept together with their function name before splitting the media condition prefix.
        let bytes = item.as_bytes();
        let mut depth = 0usize;
        let mut open_idx = None;
        for (idx, &b) in bytes.iter().enumerate().rev() {
            if b == b')' {
                depth += 1;
            } else if b == b'(' {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    open_idx = Some(idx);
                    break;
                }
            }
        }
        let open = open_idx?;
        let mut start = open;
        while start > 0 && (IDENT_BYTE_LUT[bytes[start - 1] as usize] & IDENT_FN_BIT) != 0 {
            start -= 1;
        }
        if start == open {
            // Bare parenthesized group with no function name is not a CSS length token.
            return None;
        }
        return Some(start);
    }
    item.as_bytes()
        .iter()
        .rposition(|b| b.is_ascii_whitespace())
        .map(|ws| ws + 1)
}

fn estimate_sizes_width_px(sizes: &str, viewport: ViewportHints, color_scheme: &str) -> f32 {
    let vw = viewport.width as f32;
    for raw_item in sizes.split(',') {
        let item = raw_item.trim();
        if item.is_empty() {
            continue;
        }
        let (cond, len_str) = match split_trailing_sizes_length(item) {
            Some(pos) => (item[..pos].trim(), item[pos..].trim()),
            None => ("", item),
        };
        if !cond.is_empty() && !matches_picture_media_with_scheme(cond, viewport, color_scheme) {
            continue;
        }
        if let Some(px) = parse_css_length_px(len_str, viewport) {
            return px.min(vw * 2.0);
        }
    }
    vw
}

/// Select the best candidate URL from an HTML `srcset` attribute for `viewport` and optional `sizes`.
pub fn select_srcset_candidate_with_sizes(
    srcset: &str,
    sizes: Option<&str>,
    viewport: ViewportHints,
    color_scheme: &str,
) -> Option<String> {
    let mut width_candidates: Vec<(f32, &str)> = Vec::new();
    let mut density_candidates: Vec<(f32, &str)> = Vec::new();

    for (url, w_opt, x_opt) in parse_srcset_candidates(srcset) {
        if let Some(w) = w_opt {
            width_candidates.push((w, url));
        } else if let Some(x) = x_opt {
            density_candidates.push((x, url));
        }
    }

    if !width_candidates.is_empty() {
        width_candidates.sort_by(|a, b| a.0.total_cmp(&b.0));
        let css_w = sizes
            .map(|sz| estimate_sizes_width_px(sz, viewport, color_scheme))
            .unwrap_or(viewport.width as f32);
        let target_w = css_w * viewport.dpr.max(1.0);
        if let Some((_, url)) = width_candidates.iter().find(|(w, _)| *w >= target_w) {
            return Some((*url).to_owned());
        }
        return width_candidates.last().map(|(_, u)| (*u).to_owned());
    }

    if !density_candidates.is_empty() {
        density_candidates.sort_by(|a, b| a.0.total_cmp(&b.0));
        let target_x = viewport.dpr.max(1.0);
        if let Some((_, url)) = density_candidates.iter().find(|(x, _)| *x >= target_x) {
            return Some((*url).to_owned());
        }
        return density_candidates.last().map(|(_, u)| (*u).to_owned());
    }

    None
}

/// Select the best candidate URL from an HTML `srcset` attribute for `viewport`.
pub fn select_srcset_candidate(srcset: &str, viewport: ViewportHints) -> Option<String> {
    select_srcset_candidate_with_sizes(srcset, None, viewport, "")
}

fn parse_media_length_px(rest: &str) -> Option<f32> {
    let s = rest.trim_ascii_start();
    let sb = s.as_bytes();
    let mut i = 0usize;
    let mut has_dot = false;
    let mut int_val = 0u32;
    while i < sb.len() {
        let b = sb[i];
        if b.is_ascii_digit() {
            if !has_dot && i < 7 {
                int_val = int_val * 10 + (b - b'0') as u32;
            }
            i += 1;
        } else if b == b'.' {
            has_dot = true;
            i += 1;
        } else {
            break;
        }
    }
    if i == 0 {
        return None;
    }
    let val = if !has_dot && i <= 7 {
        int_val as f32
    } else {
        s[..i].parse::<f32>().ok()?
    };
    let unit_rest = s[i..].trim_ascii_start().as_bytes();
    if unit_rest.starts_with(b"rem") || unit_rest.starts_with(b"em") {
        Some(val * 16.0)
    } else {
        Some(val)
    }
}

fn matches_picture_media_with_scheme(
    media: &str,
    viewport: ViewportHints,
    color_scheme: &str,
) -> bool {
    let m = media.trim();
    match m.len() {
        0 => return true,
        3 if m.eq_ignore_ascii_case("all") => return true,
        5 if m.eq_ignore_ascii_case("print") => return false,
        6 if m.eq_ignore_ascii_case("screen") => return true,
        7 if m.eq_ignore_ascii_case("not all") => return false,
        10 if m.eq_ignore_ascii_case("only print") => return false,
        _ => {}
    }
    let lower = ascii_lower_cow(m);
    if !color_scheme.is_empty() {
        if let Some(idx) = lower.find("prefers-color-scheme:") {
            let rest = lower[idx + 21..].trim_start();
            let want_dark = rest.starts_with("dark");
            let want_light = rest.starts_with("light");
            if want_dark && !color_scheme.eq_ignore_ascii_case("dark") {
                return false;
            }
            if want_light && !color_scheme.eq_ignore_ascii_case("light") {
                return false;
            }
        }
    }
    let vw = viewport.width as f32;
    if let Some(idx) = lower.find("min-width:") {
        if let Some(min_w) = parse_media_length_px(&lower[idx + 10..]) {
            if vw < min_w {
                return false;
            }
        }
    }
    if let Some(idx) = lower.find("max-width:") {
        if let Some(max_w) = parse_media_length_px(&lower[idx + 10..]) {
            if vw > max_w {
                return false;
            }
        }
    }
    true
}

#[allow(dead_code)]
fn matches_picture_media(media: &str, viewport: ViewportHints) -> bool {
    matches_picture_media_with_scheme(media, viewport, "")
}

fn image_set_fn_len(bytes: &[u8], i: usize) -> usize {
    if i + 18 <= bytes.len()
        && bytes[i] == b'-'
        && bytes[i..i + 18].eq_ignore_ascii_case(b"-webkit-image-set(")
        && is_css_fn_boundary(bytes, i)
    {
        18
    } else if i + 10 <= bytes.len()
        && (bytes[i] | 32) == b'i'
        && (bytes[i + 1] | 32) == b'm'
        && (bytes[i + 2] | 32) == b'a'
        && (bytes[i + 3] | 32) == b'g'
        && (bytes[i + 4] | 32) == b'e'
        && bytes[i + 5] == b'-'
        && (bytes[i + 6] | 32) == b's'
        && (bytes[i + 7] | 32) == b'e'
        && (bytes[i + 8] | 32) == b't'
        && bytes[i + 9] == b'('
        && is_css_fn_boundary(bytes, i)
    {
        10
    } else {
        0
    }
}

fn contains_ci_10(hay: &[u8], needle_lower: &[u8; 10]) -> bool {
    if hay.len() < 10 {
        return false;
    }
    let last = hay.len() - 10;
    let first = needle_lower[0];
    for i in 0..=last {
        if (hay[i] | 32) == first && hay[i..i + 10].eq_ignore_ascii_case(needle_lower) {
            return true;
        }
    }
    false
}

fn is_supported_picture_type(mime: &str) -> bool {
    let t = mime
        .split_once(';')
        .map_or(mime, |(head, _)| head)
        .trim_ascii()
        .as_bytes();
    if t.is_empty() {
        return true;
    }
    if t.len() < 9 || !t[..6].eq_ignore_ascii_case(b"image/") {
        return false;
    }
    let sub = &t[6..];
    match sub.len() {
        3 => {
            sub.eq_ignore_ascii_case(b"png")
                || sub.eq_ignore_ascii_case(b"jpg")
                || sub.eq_ignore_ascii_case(b"gif")
                || sub.eq_ignore_ascii_case(b"bmp")
        }
        4 => {
            sub.eq_ignore_ascii_case(b"avif")
                || sub.eq_ignore_ascii_case(b"webp")
                || sub.eq_ignore_ascii_case(b"apng")
                || sub.eq_ignore_ascii_case(b"jpeg")
        }
        6 => sub.eq_ignore_ascii_case(b"x-icon"),
        7 => sub.eq_ignore_ascii_case(b"svg+xml"),
        _ => false,
    }
}

fn is_print_media_attr(media: &str) -> bool {
    let l = media.trim();
    match l.len() {
        5 => l.eq_ignore_ascii_case("print"),
        10 => l.eq_ignore_ascii_case("only print"),
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CrossOriginMode {
    #[default]
    None,
    Anonymous,
    UseCredentials,
}

impl CrossOriginMode {
    fn rank(self) -> u8 {
        match self {
            CrossOriginMode::None => 0,
            CrossOriginMode::Anonymous => 1,
            CrossOriginMode::UseCredentials => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredResource {
    pub entry_type: u8,
    pub url: String,
    pub crossorigin: CrossOriginMode,
    pub is_module: bool,
}

fn parse_crossorigin_attr(attrs: &[(Cow<'_, str>, Cow<'_, str>)]) -> CrossOriginMode {
    let Some(val) = find_attr(attrs, "crossorigin") else {
        return CrossOriginMode::None;
    };
    if val.trim().eq_ignore_ascii_case("use-credentials") {
        CrossOriginMode::UseCredentials
    } else {
        CrossOriginMode::Anonymous
    }
}

fn unescape_html_attr(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    if !bytes.contains(&b'&') {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let rest = &bytes[i..];
            let (len, repl): (usize, &str) = if rest.starts_with(b"&amp;") {
                (5, "&")
            } else if rest.starts_with(b"&#38;") {
                (5, "&")
            } else if rest.starts_with(b"&#x26;") || rest.starts_with(b"&#X26;") {
                (6, "&")
            } else if rest.starts_with(b"&quot;") {
                (6, "\"")
            } else if rest.starts_with(b"&#34;") {
                (5, "\"")
            } else if rest.starts_with(b"&#39;") {
                (5, "'")
            } else if rest.starts_with(b"&apos;") {
                (6, "'")
            } else {
                i += 1;
                continue;
            };
            if i > start {
                out.push_str(&raw[start..i]);
            }
            out.push_str(repl);
            i += len;
            start = i;
            continue;
        }
        i += 1;
    }
    if start < bytes.len() {
        out.push_str(&raw[start..]);
    }
    Cow::Owned(out)
}

fn resolve_http_url(base: &Url, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("data:")
        || trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("blob:")
        || trimmed.len() >= 11 && trimmed[..11].eq_ignore_ascii_case("javascript:")
        || trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("mailto:")
    {
        return None;
    }
    let mut resolved = base.join(trimmed).ok()?;
    match resolved.scheme() {
        "http" | "https" => {
            resolved.set_fragment(None);
            Some(resolved.into())
        }
        _ => None,
    }
}

const IDENT_FN_BIT: u8 = 1;
const IDENT_US_BIT: u8 = 2;
const IDENT_COLON_BIT: u8 = 4;
const IDENT_PROP_BIT: u8 = IDENT_FN_BIT | IDENT_US_BIT;

const IDENT_BYTE_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = b'0';
    while i <= b'9' {
        t[i as usize] = IDENT_FN_BIT;
        i += 1;
    }
    let mut i = b'A';
    while i <= b'Z' {
        t[i as usize] = IDENT_FN_BIT;
        i += 1;
    }
    let mut i = b'a';
    while i <= b'z' {
        t[i as usize] = IDENT_FN_BIT;
        i += 1;
    }
    t[b'-' as usize] = IDENT_FN_BIT;
    t[b'_' as usize] = IDENT_US_BIT;
    t[b':' as usize] = IDENT_COLON_BIT;
    t
};

#[inline]
fn is_ident_byte(b: u8) -> bool {
    IDENT_BYTE_LUT[b as usize] != 0
}

fn find_ascii_case_insensitive(haystack: &[u8], start: usize, needle: &[u8]) -> Option<usize> {
    let nlen = needle.len();
    if nlen == 0 || start + nlen > haystack.len() {
        return None;
    }
    let end = haystack.len() - nlen;
    let n0 = needle[0];
    let mut i = start;
    if !n0.is_ascii_alphabetic() {
        while i <= end {
            let rel = haystack[i..=end].iter().position(|&b| b == n0)?;
            let pos = i + rel;
            if haystack[pos..pos + nlen].eq_ignore_ascii_case(needle) {
                return Some(pos);
            }
            i = pos + 1;
        }
        return None;
    }
    let n0_lo = n0 | 32;
    while i <= end {
        if (haystack[i] | 32) == n0_lo && haystack[i..i + nlen].eq_ignore_ascii_case(needle) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Parse HTML tag attributes from the slice between `<tagname` and `>`.
fn parse_attributes<'a>(slice: &'a [u8]) -> Vec<(Cow<'a, str>, Cow<'a, str>)> {
    let mut attrs = Vec::with_capacity(6);
    let mut i = 0;
    let len = slice.len();
    while i < len {
        while i < len && (slice[i].is_ascii_whitespace() || slice[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        while i < len && !slice[i].is_ascii_whitespace() && slice[i] != b'=' && slice[i] != b'/' {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let raw_name = &slice[name_start..i];
        let name: Cow<'a, str> = if raw_name.iter().all(|b| b.is_ascii() && !b.is_ascii_uppercase())
        {
            // SAFETY: all bytes are verified ASCII.
            Cow::Borrowed(unsafe { std::str::from_utf8_unchecked(raw_name) })
        } else {
            let mut s = match std::str::from_utf8(raw_name) {
                Ok(valid) => valid.to_owned(),
                Err(_) => String::from_utf8_lossy(raw_name).into_owned(),
            };
            s.make_ascii_lowercase();
            Cow::Owned(s)
        };
        while i < len && slice[i].is_ascii_whitespace() {
            i += 1;
        }
        let value: Cow<'a, str> = if i < len && slice[i] == b'=' {
            i += 1;
            while i < len && slice[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (slice[i] == b'"' || slice[i] == b'\'') {
                let quote = slice[i];
                i += 1;
                let val_start = i;
                while i < len && slice[i] != quote {
                    i += 1;
                }
                let raw_val = &slice[val_start..i];
                if i < len {
                    i += 1;
                }
                match std::str::from_utf8(raw_val) {
                    Ok(s) => unescape_html_attr(s),
                    Err(_) => {
                        let val = String::from_utf8_lossy(raw_val);
                        Cow::Owned(unescape_html_attr(&val).into_owned())
                    }
                }
            } else {
                let val_start = i;
                while i < len && !slice[i].is_ascii_whitespace() {
                    i += 1;
                }
                let raw_val = &slice[val_start..i];
                match std::str::from_utf8(raw_val) {
                    Ok(s) => unescape_html_attr(s),
                    Err(_) => {
                        let val = String::from_utf8_lossy(raw_val);
                        Cow::Owned(unescape_html_attr(&val).into_owned())
                    }
                }
            }
        } else {
            Cow::Borrowed("")
        };
        attrs.push((name, value));
    }
    attrs
}

fn find_attr<'a>(attrs: &'a [(Cow<'_, str>, Cow<'_, str>)], key: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_ref())
}

fn find_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            let Some(off) = bytes[i + 1..].iter().position(|&c| c == b) else {
                return None;
            };
            i += 1 + off + 1;
            continue;
        }
        if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Discover subresources referenced in an HTML document according to `flags`.
pub fn discover_html_subresources(
    html: &[u8],
    doc_url: &str,
    flags: u8,
    max_items: usize,
) -> Vec<DiscoveredResource> {
    discover_html_subresources_with_viewport(
        html,
        doc_url,
        flags,
        max_items,
        ViewportHints::default(),
    )
}

const DISCOVER_MAX_CANDIDATES: usize = 2048;
const DISCOVER_MAX_EMBEDDED_MEDIA: usize = 16;

fn unescape_json_url(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    if !bytes.contains(&b'\\') {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let rest = &bytes[i..];
            let (len, repl): (usize, &str) = if rest.starts_with(b"\\/") {
                (2, "/")
            } else if rest.starts_with(b"\\u0026") {
                (6, "&")
            } else if rest.starts_with(b"\\u003d") {
                (6, "=")
            } else {
                i += 1;
                continue;
            };
            if i > start {
                out.push_str(&raw[start..i]);
            }
            out.push_str(repl);
            i += len;
            start = i;
            continue;
        }
        i += 1;
    }
    if start < bytes.len() {
        out.push_str(&raw[start..]);
    }
    Cow::Owned(out)
}

/// Extract above-the-fold thumbnail/avatar URLs embedded in SSR JSON (e.g.
/// YouTube `ytInitialData`, Google inline data, Reddit media URLs) so they
/// bundle in RTT 1 even when rendered by JS.
pub fn discover_embedded_media_urls(html: &[u8], doc_url: &str, max_urls: usize) -> Vec<String> {
    let Ok(base) = Url::parse(doc_url) else {
        return Vec::new();
    };
    let cap = max_urls.min(DISCOVER_MAX_EMBEDDED_MEDIA);
    if cap == 0 {
        return Vec::new();
    }
    let text = match std::str::from_utf8(html) {
        Ok(s) => Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(html),
    };
    let prefixes = [
        "https://i.ytimg.com/vi/",
        "https:\\/\\/i.ytimg.com\\/vi\\/",
        "https://i9.ytimg.com/vi/",
        "https:\\/\\/i9.ytimg.com\\/vi\\/",
        "https://yt3.ggpht.com/",
        "https:\\/\\/yt3.ggpht.com\\/",
        "https://www.gstatic.com/images/",
        "https:\\/\\/www.gstatic.com\\/images\\/",
        "https://preview.redd.it/",
        "https:\\/\\/preview.redd.it\\/",
        "https://i.redd.it/",
        "https:\\/\\/i.redd.it\\/",
        "https://styles.redditmedia.com/",
        "https:\\/\\/styles.redditmedia.com\\/",
        "https://www.redditstatic.com/",
        "https:\\/\\/www.redditstatic.com\\/",
    ];
    let mut out = Vec::with_capacity(4);
    let mut seen = HashSet::new();
    let mut pos = 0usize;
    let bytes = text.as_bytes();
    while pos < bytes.len() && out.len() < cap {
        let Some(rel) = text[pos..].find("https:") else {
            break;
        };
        let abs = pos + rel;
        let slice = &text[abs..];
        if prefixes.iter().any(|p| slice.starts_with(p)) {
            let sbytes = slice.as_bytes();
            let scan_limit = sbytes.len().min(1026);
            let mut end = 0usize;
            for (idx, &b) in sbytes[..scan_limit].iter().enumerate() {
                if b >= 128 {
                    for (rel_idx, ch) in slice[idx..].char_indices() {
                        let abs_idx = idx + rel_idx;
                        if ch == '"'
                            || ch == '\''
                            || ch == '<'
                            || ch == '>'
                            || ch.is_whitespace()
                            || abs_idx > 1024
                        {
                            end = abs_idx;
                            break;
                        }
                        end = abs_idx + ch.len_utf8();
                    }
                    break;
                }
                if b == b'"'
                    || b == b'\''
                    || b == b'<'
                    || b == b'>'
                    || b.is_ascii_whitespace()
                    || idx > 1024
                {
                    end = idx;
                    break;
                }
                end = idx + 1;
            }
            let raw = unescape_json_url(&slice[..end]);
            let lower = raw.to_ascii_lowercase();
            if !lower.contains("generate_204")
                && !lower.contains(".js")
                && !lower.contains(".css")
            {
                if let Some(resolved) = resolve_http_url(&base, &raw) {
                    if !seen.contains(resolved.as_str()) {
                        seen.insert(resolved.clone());
                        out.push(resolved);
                    }
                }
            }
            pos = abs + end.max(6);
        } else {
            pos = abs + 6;
        }
    }
    out
}

/// Discover preload/modulepreload subresources from HTTP `Link` response headers.
pub fn discover_link_header_subresources(
    headers: &[(String, String)],
    doc_url: &str,
    flags: u8,
    max_items: usize,
) -> Vec<DiscoveredResource> {
    if max_items == 0 || flags == 0 {
        return Vec::new();
    }
    let Ok(base) = Url::parse(doc_url) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(4);
    let mut seen = HashSet::new();

    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("link") {
            continue;
        }
        // Split comma-separated Link entries while ignoring commas inside `<...>` or `"..."`.
        let mut start = 0usize;
        let mut in_angle = false;
        let mut in_quote = false;
        let bytes = v.as_bytes();
        let mut segments = Vec::new();
        for (idx, &b) in bytes.iter().enumerate() {
            if in_angle {
                if b == b'>' {
                    in_angle = false;
                }
            } else if in_quote {
                if b == b'"' {
                    in_quote = false;
                }
            } else if b == b'<' {
                in_angle = true;
            } else if b == b'"' {
                in_quote = true;
            } else if b == b',' {
                segments.push(&v[start..idx]);
                start = idx + 1;
            }
        }
        segments.push(&v[start..]);

        for seg in segments {
            if out.len() >= max_items {
                return out;
            }
            let s = seg.trim();
            let Some(after_lt) = s.strip_prefix('<') else { continue };
            let Some(gt_idx) = after_lt.find('>') else { continue };
            let raw_url = after_lt[..gt_idx].trim();
            let params_str = &after_lt[gt_idx + 1..];

            let mut rel = "";
            let mut as_attr = "";
            let mut crossorigin = CrossOriginMode::None;
            for p in params_str.split(';') {
                let pt = p.trim();
                if pt.is_empty() {
                    continue;
                }
                if let Some((pk, pv)) = pt.split_once('=') {
                    let pk = pk.trim();
                    let pv = pv.trim().trim_matches('"');
                    if pk.eq_ignore_ascii_case("rel") {
                        rel = pv;
                    } else if pk.eq_ignore_ascii_case("as") {
                        as_attr = pv;
                    } else if pk.eq_ignore_ascii_case("crossorigin") {
                        crossorigin = if pv.eq_ignore_ascii_case("use-credentials") {
                            CrossOriginMode::UseCredentials
                        } else {
                            CrossOriginMode::Anonymous
                        };
                    }
                } else if pt.eq_ignore_ascii_case("crossorigin") {
                    crossorigin = CrossOriginMode::Anonymous;
                }
            }

            let mut is_module = false;
            let mut is_preload = false;
            if rel.len() == 7 && rel.eq_ignore_ascii_case("preload") {
                is_preload = true;
            } else if rel.len() == 13 && rel.eq_ignore_ascii_case("modulepreload") {
                is_module = true;
            } else if rel.eq_ignore_ascii_case("stylesheet")
                || rel.eq_ignore_ascii_case("icon")
                || rel.eq_ignore_ascii_case("preconnect")
                || rel.eq_ignore_ascii_case("dns-prefetch")
                || rel.eq_ignore_ascii_case("alternate")
            {
                continue;
            } else {
                for tok in rel.split_whitespace() {
                    if tok.len() == 13 && tok.eq_ignore_ascii_case("modulepreload") {
                        is_module = true;
                    } else if tok.len() == 7 && tok.eq_ignore_ascii_case("preload") {
                        is_preload = true;
                    }
                }
            }
            if !is_module && !is_preload {
                continue;
            }
            let entry_type = if is_module || (as_attr.len() == 6 && as_attr.eq_ignore_ascii_case("script")) {
                ((flags & FLAG_JS) != 0).then_some(ENTRY_JS)
            } else if as_attr.len() == 5 && as_attr.eq_ignore_ascii_case("style") {
                ((flags & FLAG_CSS) != 0).then_some(ENTRY_CSS)
            } else if as_attr.len() == 4 && as_attr.eq_ignore_ascii_case("font") {
                ((flags & FLAG_FONTS) != 0).then_some(ENTRY_FONT)
            } else if as_attr.len() == 5 && as_attr.eq_ignore_ascii_case("image") {
                ((flags & FLAG_ICONS) != 0).then_some(ENTRY_ICON)
            } else {
                None
            };
            if let Some(et) = entry_type {
                if let Some(resolved) = resolve_http_url(&base, raw_url) {
                    if !seen.contains(resolved.as_str()) {
                        seen.insert(resolved.clone());
                        out.push(DiscoveredResource {
                            entry_type: et,
                            url: resolved,
                            crossorigin,
                            is_module,
                        });
                    }
                }
            }
        }
    }
    out
}

/// Discover subresources referenced in an HTML document according to `flags` and requester `viewport`.
pub fn discover_html_subresources_with_viewport(
    html: &[u8],
    doc_url: &str,
    flags: u8,
    max_items: usize,
    viewport: ViewportHints,
) -> Vec<DiscoveredResource> {
    discover_html_subresources_with_options(html, doc_url, flags, max_items, viewport, "")
}

/// Discover subresources referenced in an HTML document with viewport and color scheme hints.
pub fn discover_html_subresources_with_options(
    html: &[u8],
    doc_url: &str,
    flags: u8,
    max_items: usize,
    viewport: ViewportHints,
    color_scheme: &str,
) -> Vec<DiscoveredResource> {
    if max_items == 0 {
        return Vec::new();
    }
    let mut base = match Url::parse(doc_url) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    struct Candidate {
        priority: u8,
        order: usize,
        res: DiscoveredResource,
    }
    let candidate_cap = max_items.max(DISCOVER_MAX_CANDIDATES);
    let init_cap = candidate_cap.min(64);
    let mut candidates: Vec<Candidate> = Vec::with_capacity(init_cap);
    let mut seen: HashMap<String, usize> = HashMap::with_capacity(init_cap);
    let mut next_order = 0usize;
    let mut i = 0;
    let len = html.len();
    let mut seen_base_href = false;
    let mut in_picture = false;
    let mut picture_source_matched = false;

    let push_res = |candidates: &mut Vec<Candidate>,
                    seen: &mut HashMap<String, usize>,
                    next_order: &mut usize,
                    priority: u8,
                    entry_type: u8,
                    url: String,
                    crossorigin: CrossOriginMode,
                    is_module: bool| {
        if let Some(&idx) = seen.get(&url) {
            if priority < candidates[idx].priority {
                candidates[idx].priority = priority;
                candidates[idx].res.entry_type = entry_type;
            }
            if crossorigin.rank() > candidates[idx].res.crossorigin.rank() {
                candidates[idx].res.crossorigin = crossorigin;
            }
            candidates[idx].res.is_module |= is_module;
            return;
        }
        if candidates.len() >= candidate_cap {
            return;
        }
        let idx = candidates.len();
        seen.insert(url.clone(), idx);
        let order = *next_order;
        *next_order += 1;
        candidates.push(Candidate {
            priority,
            order,
            res: DiscoveredResource {
                entry_type,
                url,
                crossorigin,
                is_module,
            },
        });
    };

    while i < len {
        let Some(rel_lt) = html[i..].iter().position(|&b| b == b'<') else {
            break;
        };
        i += rel_lt;

        // Skip HTML comments <!-- ... -->
        if i + 4 <= len && &html[i..i + 4] == b"<!--" {
            if let Some(end) = find_ascii_case_insensitive(html, i + 4, b"-->") {
                i = end + 3;
            } else {
                break;
            }
            continue;
        }

        // Track closing </picture> so picture source matching resets cleanly.
        if i + 2 < len && html[i + 1] == b'/' {
            let cs = i + 2;
            let mut ce = cs;
            while ce < len && is_ident_byte(html[ce]) {
                ce += 1;
            }
            if ce - cs == 7
                && (html[cs] | 32) == b'p'
                && (html[cs + 1] | 32) == b'i'
                && (html[cs + 2] | 32) == b'c'
                && (html[cs + 3] | 32) == b't'
                && (html[cs + 4] | 32) == b'u'
                && (html[cs + 5] | 32) == b'r'
                && (html[cs + 6] | 32) == b'e'
            {
                in_picture = false;
                picture_source_matched = false;
            }
            i = ce;
            continue;
        }

        // Skip doctype, processing instructions
        if i + 1 >= len || html[i + 1] == b'!' || html[i + 1] == b'?' {
            i += 1;
            continue;
        }

        let name_start = i + 1;
        let mut name_end = name_start;
        while name_end < len && is_ident_byte(html[name_end]) {
            name_end += 1;
        }
        if name_end == name_start {
            i += 1;
            continue;
        }

        let tag_end = match find_tag_end(html, name_end) {
            Some(pos) => pos,
            None => break,
        };
        let tag_raw = &html[name_start..name_end];
        let tag_name: &str = match tag_raw.len() {
            3 if tag_raw.eq_ignore_ascii_case(b"img") => "img",
            3 if tag_raw.eq_ignore_ascii_case(b"use") => "use",
            4 if tag_raw.eq_ignore_ascii_case(b"base") => "base",
            4 if tag_raw.eq_ignore_ascii_case(b"link") => "link",
            5 if tag_raw.eq_ignore_ascii_case(b"style") => "style",
            5 if tag_raw.eq_ignore_ascii_case(b"video") => "video",
            5 if tag_raw.eq_ignore_ascii_case(b"image") => "image",
            6 if tag_raw.eq_ignore_ascii_case(b"script") => "script",
            6 if tag_raw.eq_ignore_ascii_case(b"source") => "source",
            7 if tag_raw.eq_ignore_ascii_case(b"picture") => "picture",
            8 if tag_raw.eq_ignore_ascii_case(b"noscript") => "noscript",
            8 if tag_raw.eq_ignore_ascii_case(b"template") => "template",
            8 if tag_raw.eq_ignore_ascii_case(b"textarea") => "textarea",
            _ => "",
        };
        let attr_slice = &html[name_end..tag_end];
        i = tag_end + 1;

        let mut parsed_attrs: Option<Vec<(Cow<'_, str>, Cow<'_, str>)>> = None;
        fn get_attrs<'a, 's>(
            parsed_attrs: &'a mut Option<Vec<(Cow<'s, str>, Cow<'s, str>)>>,
            attr_slice: &'s [u8],
        ) -> &'a [(Cow<'s, str>, Cow<'s, str>)] {
            parsed_attrs.get_or_insert_with(|| parse_attributes(attr_slice))
        }

        match tag_name {
            "noscript" | "template" | "textarea" => {
                // Skip content inside non-rendered containers so hidden fallback resources
                // are not bundled eagerly.
                let close_pat: &[u8] = match tag_name {
                    "noscript" => b"</noscript",
                    "template" => b"</template",
                    _ => b"</textarea",
                };
                if let Some(close) = find_ascii_case_insensitive(html, i, close_pat) {
                    if let Some(gt) = find_tag_end(html, close + close_pat.len()) {
                        i = gt + 1;
                    } else {
                        break;
                    }
                } else {
                    break;
                }
                continue;
            }
            "picture" => {
                in_picture = true;
                picture_source_matched = false;
                continue;
            }
            "base" => {
                if !seen_base_href {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    if let Some(href) = find_attr(attrs, "href") {
                        if let Ok(new_base) = base.join(href.trim()) {
                            if matches!(new_base.scheme(), "http" | "https") {
                                base = new_base;
                                seen_base_href = true;
                            }
                        }
                    }
                }
            }
            "link" => {
                const REL_ALTERNATE: u8 = 1 << 0;
                const REL_STYLESHEET: u8 = 1 << 1;
                const REL_MODULEPRELOAD: u8 = 1 << 2;
                const REL_ICON: u8 = 1 << 3;
                const REL_PRELOAD: u8 = 1 << 4;
                let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                let rel = find_attr(attrs, "rel").unwrap_or("");
                let media = find_attr(attrs, "media").unwrap_or("");
                let mut rel_bits = 0u8;
                match rel.len() {
                    4 if rel.eq_ignore_ascii_case("icon") => rel_bits = REL_ICON,
                    7 if rel.eq_ignore_ascii_case("preload") => rel_bits = REL_PRELOAD,
                    8 if rel.eq_ignore_ascii_case("manifest") => rel_bits = REL_ICON,
                    9 if rel.eq_ignore_ascii_case("alternate") => rel_bits = REL_ALTERNATE,
                    9 if rel.eq_ignore_ascii_case("mask-icon") => rel_bits = REL_ICON,
                    9 if rel.eq_ignore_ascii_case("canonical") => {}
                    10 if rel.eq_ignore_ascii_case("stylesheet") => rel_bits = REL_STYLESHEET,
                    10 if rel.eq_ignore_ascii_case("preconnect") => {}
                    12 if rel.eq_ignore_ascii_case("dns-prefetch") => {}
                    13 if rel.eq_ignore_ascii_case("modulepreload") => {
                        rel_bits = REL_MODULEPRELOAD;
                    }
                    16 if rel.eq_ignore_ascii_case("apple-touch-icon") => rel_bits = REL_ICON,
                    28 if rel.eq_ignore_ascii_case("apple-touch-icon-precomposed") => {
                        rel_bits = REL_ICON;
                    }
                    _ => {
                        for tok in rel.split_ascii_whitespace() {
                            match tok.len() {
                                4 if tok.eq_ignore_ascii_case("icon") => rel_bits |= REL_ICON,
                                7 if tok.eq_ignore_ascii_case("preload") => rel_bits |= REL_PRELOAD,
                                8 if tok.eq_ignore_ascii_case("manifest") => rel_bits |= REL_ICON,
                                9 => {
                                    if tok.eq_ignore_ascii_case("alternate") {
                                        rel_bits |= REL_ALTERNATE;
                                    } else if tok.eq_ignore_ascii_case("mask-icon") {
                                        rel_bits |= REL_ICON;
                                    }
                                }
                                10 if tok.eq_ignore_ascii_case("stylesheet") => {
                                    rel_bits |= REL_STYLESHEET;
                                }
                                13 if tok.eq_ignore_ascii_case("modulepreload") => {
                                    rel_bits |= REL_MODULEPRELOAD;
                                }
                                16 if tok.eq_ignore_ascii_case("apple-touch-icon") => {
                                    rel_bits |= REL_ICON;
                                }
                                28 if tok.eq_ignore_ascii_case("apple-touch-icon-precomposed") => {
                                    rel_bits |= REL_ICON;
                                }
                                _ => {}
                            }
                        }
                    }
                }
                if (rel_bits & (REL_ALTERNATE | REL_STYLESHEET))
                    == (REL_ALTERNATE | REL_STYLESHEET)
                {
                    continue;
                }
                let crossorigin = parse_crossorigin_attr(attrs);
                let is_module = (rel_bits & REL_MODULEPRELOAD) != 0;
                let href = find_attr(attrs, "href").unwrap_or("");
                let mut entry_type = None;
                let mut prio = 2u8;
                let mut resolved_url: Option<String> = None;

                if (rel_bits & REL_STYLESHEET) != 0 {
                    if (flags & FLAG_CSS) != 0 && !is_print_media_attr(media) && !href.is_empty() {
                        entry_type = Some(ENTRY_CSS);
                        prio = 0;
                    }
                } else if (rel_bits & REL_ICON) != 0 {
                    if (flags & FLAG_ICONS) != 0 && !href.is_empty() {
                        entry_type = Some(ENTRY_ICON);
                        prio = 2;
                    }
                } else if (rel_bits & REL_PRELOAD) != 0 || is_module {
                    // Notice: rel="prefetch" is intentionally excluded from 1-RTT critical bundling.
                    let as_attr = find_attr(attrs, "as").unwrap_or("");
                    let as_is_script =
                        as_attr.len() == 6 && as_attr.eq_ignore_ascii_case("script");
                    let as_is_style =
                        as_attr.len() == 5 && as_attr.eq_ignore_ascii_case("style");
                    let as_is_font =
                        as_attr.len() == 4 && as_attr.eq_ignore_ascii_case("font");
                    let as_is_image =
                        as_attr.len() == 5 && as_attr.eq_ignore_ascii_case("image");
                    if is_module || as_is_script {
                        if (flags & FLAG_JS) != 0 && !href.is_empty() {
                            entry_type = Some(ENTRY_JS);
                            prio = if is_module { 1 } else { 3 };
                        }
                    } else if as_is_style && (flags & FLAG_CSS) != 0 && !is_print_media_attr(media) && !href.is_empty() {
                        entry_type = Some(ENTRY_CSS);
                        prio = 0;
                    } else if as_is_font && (flags & FLAG_FONTS) != 0 && !href.is_empty() {
                        entry_type = Some(ENTRY_FONT);
                        prio = 0;
                    } else if as_is_image && (flags & FLAG_ICONS) != 0 {
                        entry_type = Some(ENTRY_ICON);
                        prio = 2;
                        if let Some(imagesrcset) = find_attr(attrs, "imagesrcset") {
                            let imagesizes = find_attr(attrs, "imagesizes");
                            if let Some(chosen) = select_srcset_candidate_with_sizes(
                                imagesrcset,
                                imagesizes,
                                viewport,
                                color_scheme,
                            ) {
                                resolved_url = resolve_http_url(&base, &chosen);
                            }
                        }
                    }
                }
                if let Some(et) = entry_type {
                    let target = resolved_url.or_else(|| {
                        if href.is_empty() {
                            None
                        } else {
                            resolve_http_url(&base, href)
                        }
                    });
                    if let Some(resolved) = target {
                        push_res(
                            &mut candidates,
                            &mut seen,
                            &mut next_order,
                            prio,
                            et,
                            resolved,
                            crossorigin,
                            is_module,
                        );
                    }
                }
            }
            "script" => {
                if (flags & FLAG_JS) != 0 {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    if let Some(src) = find_attr(attrs, "src") {
                        let script_type = find_attr(attrs, "type").unwrap_or("");
                        let is_module = script_type.len() == 6
                            && script_type.eq_ignore_ascii_case("module");
                        let st_bytes = script_type.as_bytes();
                        let executable = script_type.is_empty()
                            || is_module
                            || contains_ci_10(st_bytes, b"javascript")
                            || contains_ci_10(st_bytes, b"ecmascript");
                        if executable {
                            let crossorigin = parse_crossorigin_attr(attrs);
                            if let Some(resolved) = resolve_http_url(&base, src) {
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    1,
                                    ENTRY_JS,
                                    resolved,
                                    crossorigin,
                                    is_module,
                                );
                            }
                        }
                    }
                }
                // Skip raw script body until </script>
                if let Some(close) = find_ascii_case_insensitive(html, i, b"</script") {
                    if let Some(gt) = find_tag_end(html, close + 8) {
                        i = gt + 1;
                    } else {
                        break;
                    }
                }
            }
            "style" => {
                if let Some(close) = find_ascii_case_insensitive(html, i, b"</style") {
                    if (flags & (FLAG_CSS | FLAG_FONTS | FLAG_ICONS)) != 0 {
                        let css_slice = &html[i..close];
                        let css_sub = discover_css_subresources(
                            css_slice,
                            base.as_str(),
                            flags,
                            candidate_cap,
                        );
                        for r in css_sub {
                            let prio = if r.entry_type == ENTRY_ICON { 3 } else { 0 };
                            push_res(
                                &mut candidates,
                                &mut seen,
                                &mut next_order,
                                prio,
                                r.entry_type,
                                r.url,
                                r.crossorigin,
                                r.is_module,
                            );
                        }
                    }
                    if let Some(gt) = find_tag_end(html, close + 7) {
                        i = gt + 1;
                    } else {
                        break;
                    }
                }
            }
            "source" => {
                if (flags & FLAG_ICONS) != 0 && (!in_picture || !picture_source_matched) {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    if let Some(srcset) = find_attr(attrs, "srcset") {
                        let media = find_attr(attrs, "media").unwrap_or("");
                        let type_attr = find_attr(attrs, "type").unwrap_or("");
                        let sizes = find_attr(attrs, "sizes");
                        if is_supported_picture_type(type_attr)
                            && matches_picture_media_with_scheme(media, viewport, color_scheme)
                        {
                            if let Some(chosen) = select_srcset_candidate_with_sizes(
                                srcset,
                                sizes,
                                viewport,
                                color_scheme,
                            ) {
                                if let Some(resolved) = resolve_http_url(&base, &chosen) {
                                    push_res(
                                        &mut candidates,
                                        &mut seen,
                                        &mut next_order,
                                        3,
                                        ENTRY_ICON,
                                        resolved,
                                        CrossOriginMode::None,
                                        false,
                                    );
                                    if in_picture {
                                        picture_source_matched = true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "img" => {
                // Skip img src when an earlier <picture><source> already matched.
                if (flags & FLAG_ICONS) != 0 && !(in_picture && picture_source_matched) {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    let mut crossorigin = None;
                    let loading = find_attr(attrs, "loading").unwrap_or("");
                    let is_lazy =
                        loading.len() == 4 && loading.eq_ignore_ascii_case("lazy");
                    if !is_lazy {
                        let sizes = find_attr(attrs, "sizes");
                        let chosen = find_attr(attrs, "srcset")
                            .and_then(|ss| {
                                select_srcset_candidate_with_sizes(
                                    ss,
                                    sizes,
                                    viewport,
                                    color_scheme,
                                )
                            })
                            .or_else(|| find_attr(attrs, "src").map(|s| s.to_owned()));
                        if let Some(src) = chosen {
                            if let Some(resolved) = resolve_http_url(&base, &src) {
                                let co = *crossorigin.get_or_insert_with(|| parse_crossorigin_attr(attrs));
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    3,
                                    ENTRY_ICON,
                                    resolved,
                                    co,
                                    false,
                                );
                            }
                        }
                    }
                    for lazy_attr in ["data-src", "data-lazy-src"] {
                        if let Some(src) = find_attr(attrs, lazy_attr) {
                            if let Some(resolved) = resolve_http_url(&base, src) {
                                let co = *crossorigin.get_or_insert_with(|| parse_crossorigin_attr(attrs));
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    3,
                                    ENTRY_ICON,
                                    resolved,
                                    co,
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            "video" => {
                if (flags & FLAG_ICONS) != 0 {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    if let Some(poster) = find_attr(attrs, "poster") {
                        if let Some(resolved) = resolve_http_url(&base, poster) {
                            push_res(
                                &mut candidates,
                                &mut seen,
                                &mut next_order,
                                3,
                                ENTRY_ICON,
                                resolved,
                                parse_crossorigin_attr(attrs),
                                false,
                            );
                        }
                    }
                }
            }
            "image" | "use" => {
                if (flags & FLAG_ICONS) != 0 {
                    let attrs = get_attrs(&mut parsed_attrs, attr_slice);
                    for attr_name in ["href", "xlink:href"] {
                        if let Some(href) = find_attr(attrs, attr_name) {
                            if let Some(resolved) = resolve_http_url(&base, href) {
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    3,
                                    ENTRY_ICON,
                                    resolved,
                                    CrossOriginMode::None,
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            _ => {}
        }

        // Scan inline `style="..."` and legacy `background="..."` on any element.
        let need_style = (flags & (FLAG_ICONS | FLAG_FONTS | FLAG_CSS)) != 0
            && find_ascii_case_insensitive(attr_slice, 0, b"style").is_some();
        let need_bg = (flags & FLAG_ICONS) != 0
            && find_ascii_case_insensitive(attr_slice, 0, b"background").is_some();
        if need_style || need_bg {
            let attrs = get_attrs(&mut parsed_attrs, attr_slice);
            if need_bg {
                if let Some(bg) = find_attr(attrs, "background") {
                    if let Some(resolved) = resolve_http_url(&base, bg) {
                        push_res(
                            &mut candidates,
                            &mut seen,
                            &mut next_order,
                            1,
                            ENTRY_ICON,
                            resolved,
                            CrossOriginMode::None,
                            false,
                        );
                    }
                }
            }
            if need_style {
                if let Some(style_val) = find_attr(attrs, "style") {
                    let style_sub = discover_css_subresources(
                        style_val.as_bytes(),
                        base.as_str(),
                        flags,
                        candidate_cap,
                    );
                    for r in style_sub {
                        let prio = if r.entry_type == ENTRY_ICON { 3 } else { 0 };
                        push_res(
                            &mut candidates,
                            &mut seen,
                            &mut next_order,
                            prio,
                            r.entry_type,
                            r.url,
                            r.crossorigin,
                            r.is_module,
                        );
                    }
                }
            }
        }
    }

    if (flags & FLAG_ICONS) != 0 {
        for media_url in discover_embedded_media_urls(html, base.as_str(), DISCOVER_MAX_EMBEDDED_MEDIA) {
            push_res(
                &mut candidates,
                &mut seen,
                &mut next_order,
                2,
                ENTRY_ICON,
                media_url,
                CrossOriginMode::None,
                false,
            );
        }
    }

    if candidates.len() > 1 {
        let mut sorted = true;
        for i in 1..candidates.len() {
            if (candidates[i].priority, candidates[i].order)
                < (candidates[i - 1].priority, candidates[i - 1].order)
            {
                sorted = false;
                break;
            }
        }
        if !sorted {
            candidates.sort_by_key(|c| (c.priority, c.order));
        }
    }
    candidates.truncate(max_items);
    candidates.into_iter().map(|c| c.res).collect()
}

fn strip_css_comments(css: &str) -> Cow<'_, str> {
    if !css.contains("/*") {
        return Cow::Borrowed(css);
    }
    let bytes = css.as_bytes();
    let mut out = Vec::<u8>::with_capacity(bytes.len());
    let mut i = 0;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            out.push(b);
            if b == b'\\' && i + 1 < bytes.len() {
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = b;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(b' ');
            continue;
        }
        out.push(b);
        i += 1;
    }
    Cow::Owned(String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// Extract the URL argument from `url(...)` starting at `start` (pointing just after `url(`).
/// Returns `(extracted_url, next_index_after_close_paren)`.
fn extract_css_url_arg(s: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    let mut i = start;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b'"' || bytes[i] == b'\'' {
        let q = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != q {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
            } else {
                i += 1;
            }
        }
        let val = &s[val_start..i];
        while i < bytes.len() && bytes[i] != b')' {
            i += 1;
        }
        Some((val, (i + 1).min(bytes.len())))
    } else {
        let val_start = i;
        while i < bytes.len() && bytes[i] != b')' {
            i += 1;
        }
        let val = s[val_start..i].trim();
        Some((val, (i + 1).min(bytes.len())))
    }
}

fn ends_ci(hay: &str, suffix: &[u8]) -> bool {
    let hb = hay.as_bytes();
    let n = suffix.len();
    hb.len() >= n && hb[hb.len() - n..].eq_ignore_ascii_case(suffix)
}

fn starts_ci(hay: &str, prefix: &[u8]) -> bool {
    let hb = hay.as_bytes();
    let n = prefix.len();
    hb.len() >= n && hb[..n].eq_ignore_ascii_case(prefix)
}

fn is_extensionless_image_cdn(resolved_url: &str) -> bool {
    let Ok(u) = Url::parse(resolved_url) else {
        return false;
    };
    let host = u.host_str().unwrap_or("");
    let path = u.path();
    host.eq_ignore_ascii_case("yt3.ggpht.com")
        || ends_ci(host, b".ggpht.com")
        || host.eq_ignore_ascii_case("lh3.googleusercontent.com")
        || (ends_ci(host, b".googleusercontent.com")
            && !ends_ci(path, b".js")
            && !ends_ci(path, b".css"))
        || starts_ci(path, b"/_next/image")
}

fn classify_css_url_asset_with_context(
    resolved_url: &str,
    flags: u8,
    in_image_context: bool,
) -> Option<u8> {
    let path = resolved_url
        .split(['?', '#'])
        .next()
        .unwrap_or(resolved_url);
    if let Some((_, ext)) = path.rsplit_once('.') {
        match ext.len() {
            2 if ext.eq_ignore_ascii_case("js") => return None,
            3 => {
                if ext.eq_ignore_ascii_case("ttf") || ext.eq_ignore_ascii_case("otf") {
                    return ((flags & FLAG_FONTS) != 0).then_some(ENTRY_FONT);
                }
                if ext.eq_ignore_ascii_case("eot")
                    || ext.eq_ignore_ascii_case("css")
                    || ext.eq_ignore_ascii_case("mjs")
                    || ext.eq_ignore_ascii_case("map")
                {
                    return None;
                }
                if ext.eq_ignore_ascii_case("svg")
                    || ext.eq_ignore_ascii_case("png")
                    || ext.eq_ignore_ascii_case("jpg")
                    || ext.eq_ignore_ascii_case("gif")
                    || ext.eq_ignore_ascii_case("ico")
                    || ext.eq_ignore_ascii_case("bmp")
                {
                    return ((flags & FLAG_ICONS) != 0).then_some(ENTRY_ICON);
                }
            }
            4 => {
                if ext.eq_ignore_ascii_case("woff") {
                    return ((flags & FLAG_FONTS) != 0).then_some(ENTRY_FONT);
                }
                if ext.eq_ignore_ascii_case("json") {
                    return None;
                }
                if ext.eq_ignore_ascii_case("webp")
                    || ext.eq_ignore_ascii_case("jpeg")
                    || ext.eq_ignore_ascii_case("avif")
                    || ext.eq_ignore_ascii_case("apng")
                {
                    return ((flags & FLAG_ICONS) != 0).then_some(ENTRY_ICON);
                }
            }
            5 if ext.eq_ignore_ascii_case("woff2") => {
                return ((flags & FLAG_FONTS) != 0).then_some(ENTRY_FONT);
            }
            _ => {}
        }
    }
    if in_image_context || is_extensionless_image_cdn(resolved_url) {
        return ((flags & FLAG_ICONS) != 0).then_some(ENTRY_ICON);
    }
    None
}

#[allow(dead_code)]
fn classify_css_url_asset(resolved_url: &str, flags: u8) -> Option<u8> {
    classify_css_url_asset_with_context(resolved_url, flags, false)
}

fn current_css_prop(clean: &str, decl_start: usize, pos: usize) -> Option<std::borrow::Cow<'_, str>> {
    if decl_start >= pos || pos > clean.len() {
        return None;
    }
    let slice = &clean[decl_start..pos];
    let colon = slice.as_bytes().iter().position(|&b| b == b':')?;
    let prop = slice[..colon].trim();
    if prop.is_empty()
        || !prop
            .bytes()
            .all(|b| (IDENT_BYTE_LUT[b as usize] & IDENT_PROP_BIT) != 0)
    {
        return None;
    }
    Some(ascii_lower_cow(prop))
}

fn is_image_css_property(prop: &str) -> bool {
    let b = prop.as_bytes();
    let Some(&first) = b.first() else {
        return false;
    };
    match first {
        b'b' => b.starts_with(b"background") || b.starts_with(b"border-image"),
        b'm' => b.starts_with(b"mask"),
        b'-' => b.starts_with(b"--") || b.starts_with(b"-webkit-mask"),
        b'c' => b == b"content" || b == b"cursor",
        b'l' => b == b"list-style-image" || b == b"list-style",
        _ => false,
    }
}

fn is_latin_font_face_block(block: &str, url: &str) -> bool {
    let lower_block = block.to_ascii_lowercase();
    if let Some(ur_idx) = lower_block.find("unicode-range") {
        let rest = &lower_block[ur_idx..];
        let end = rest.find(';').unwrap_or(rest.len());
        let range = &rest[..end];
        if range.contains("u+0000")
            || range.contains("u+00-ff")
            || range.contains("u+0020")
            || range.contains("u+0-ff")
        {
            return true;
        }
        return false;
    }
    let lower_url = url.to_ascii_lowercase();
    if lower_url.contains("latin") && !lower_url.contains("latin-ext") {
        return true;
    }
    false
}

#[inline]
fn is_css_fn_boundary(bytes: &[u8], i: usize) -> bool {
    i == 0 || (IDENT_BYTE_LUT[bytes[i - 1] as usize] & IDENT_PROP_BIT) == 0
}

fn parse_image_set_items(
    clean: &str,
    start_after_paren: usize,
    base: &Url,
    flags: u8,
    max_items: usize,
    out: &mut Vec<DiscoveredResource>,
    seen: &mut HashSet<String>,
) -> usize {
    let bytes = clean.as_bytes();
    let mut i = start_after_paren;
    let mut depth = 1usize;

    while i < bytes.len() && depth > 0 {
        let b = bytes[i];
        if b == b'(' {
            depth += 1;
            i += 1;
            continue;
        }
        if b == b')' {
            depth -= 1;
            i += 1;
            continue;
        }
        if depth == 1 && (b == b'"' || b == b'\'') {
            let q = b;
            i += 1;
            let s_start = i;
            while i < bytes.len() && bytes[i] != q {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            let raw_str = &clean[s_start..i];
            if i < bytes.len() {
                i += 1;
            }
            if out.len() < max_items && (flags & (FLAG_ICONS | FLAG_FONTS)) != 0 {
                if let Some(resolved) = resolve_http_url(base, raw_str) {
                    if let Some(et) = classify_css_url_asset_with_context(&resolved, flags, true) {
                        if !seen.contains(resolved.as_str()) {
                            seen.insert(resolved.clone());
                            out.push(DiscoveredResource {
                                entry_type: et,
                                url: resolved,
                                crossorigin: CrossOriginMode::None,
                                is_module: false,
                            });
                        }
                    }
                }
            }
            continue;
        }
        if b == b'"' || b == b'\'' {
            // Skip quoted string inside nested function such as type("image/webp").
            let q = b;
            i += 1;
            while i < bytes.len() && bytes[i] != q {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if depth == 1
            && i + 4 <= bytes.len()
            && bytes[i..i + 4].eq_ignore_ascii_case(b"url(")
            && is_css_fn_boundary(bytes, i)
        {
            if let Some((u, next_i)) = extract_css_url_arg(clean, i + 4) {
                if out.len() < max_items && (flags & (FLAG_ICONS | FLAG_FONTS)) != 0 {
                    if let Some(resolved) = resolve_http_url(base, u) {
                        if let Some(et) = classify_css_url_asset_with_context(&resolved, flags, true) {
                            if !seen.contains(resolved.as_str()) {
                                seen.insert(resolved.clone());
                                out.push(DiscoveredResource {
                                    entry_type: et,
                                    url: resolved,
                                    crossorigin: CrossOriginMode::None,
                                    is_module: false,
                                });
                            }
                        }
                    }
                }
                i = next_i;
                continue;
            }
        }
        i += 1;
    }
    i
}

/// Discover `@import` stylesheets, `@font-face` `url(...)` fonts, and critical CSS `url(...)` icons/images.
pub fn discover_css_subresources(
    css_bytes: &[u8],
    css_url: &str,
    flags: u8,
    max_items: usize,
) -> Vec<DiscoveredResource> {
    if !css_bytes.contains(&b'(') && !css_bytes.contains(&b'@') {
        return Vec::new();
    }
    let base = match Url::parse(css_url) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let text = match std::str::from_utf8(css_bytes) {
        Ok(s) => Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(css_bytes),
    };
    let clean = strip_css_comments(&text);
    let bytes = clean.as_bytes();
    let mut out = Vec::with_capacity(4);
    let mut latin_fonts: Vec<DiscoveredResource> = Vec::new();
    let mut other_fonts: Vec<DiscoveredResource> = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0;
    let mut decl_start = 0usize;

    let push_res = |out: &mut Vec<DiscoveredResource>,
                    seen: &mut HashSet<String>,
                    entry_type: u8,
                    url: String| {
        if out.len() < max_items && !seen.contains(url.as_str()) {
            seen.insert(url.clone());
            out.push(DiscoveredResource {
                entry_type,
                url,
                crossorigin: CrossOriginMode::None,
                is_module: false,
            });
        }
    };

    while i < bytes.len() && out.len() < max_items {
        if bytes[i] == b';' || bytes[i] == b'{' || bytes[i] == b'}' {
            decl_start = i + 1;
            i += 1;
            continue;
        }
        // Skip quoted strings outside url(...) / image-set(...) so e.g. content: "url(a.png)" is not mistaken for an asset.
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            i += 1;
            while i < bytes.len() && bytes[i] != q {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'@' {
            let rest = &clean[i + 1..];
            let rb = rest.as_bytes();

            if rb.len() > 6
                && rb[..6].eq_ignore_ascii_case(b"import")
                && (rb[6].is_ascii_whitespace() || rb[6] == b'"' || rb[6] == b'\'')
            {
                let mut j = i + 7;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let mut raw_url = None;
                if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                    let q = bytes[j];
                    j += 1;
                    let start = j;
                    while j < bytes.len() && bytes[j] != q {
                        j += 1;
                    }
                    raw_url = Some(&clean[start..j]);
                    if j < bytes.len() {
                        j += 1;
                    }
                } else if j + 4 <= bytes.len()
                    && bytes[j..j + 4].eq_ignore_ascii_case(b"url(")
                {
                    if let Some((u, next_j)) = extract_css_url_arg(&clean, j + 4) {
                        raw_url = Some(u);
                        j = next_j;
                    }
                }
                if (flags & FLAG_CSS) != 0 {
                    if let Some(u) = raw_url {
                        if let Some(resolved) = resolve_http_url(&base, u) {
                            push_res(&mut out, &mut seen, ENTRY_CSS, resolved);
                        }
                    }
                }
                i = j;
                continue;
            } else if rb.len() > 9
                && rb[..9].eq_ignore_ascii_case(b"font-face")
                && (rb[9].is_ascii_whitespace() || rb[9] == b'{')
            {
                // Find the matching `{ ... }` block of `@font-face`
                if let Some(open_rel) = clean[i + 10..].find('{') {
                    let block_start = i + 10 + open_rel + 1;
                    let mut depth = 1usize;
                    let mut j = block_start;
                    while j < bytes.len() && depth > 0 {
                        if bytes[j] == b'{' {
                            depth += 1;
                        } else if bytes[j] == b'}' {
                            depth -= 1;
                        }
                        j += 1;
                    }
                    let block_end = j.saturating_sub(1);
                    if (flags & FLAG_FONTS) != 0 && block_end > block_start {
                        let block = &clean[block_start..block_end];
                        let block_bytes = block.as_bytes();
                        let mut k = 0;
                        let mut woff2_urls: Vec<String> = Vec::new();
                        let mut other_urls: Vec<String> = Vec::new();
                        while k + 4 <= block_bytes.len() {
                            if block_bytes[k..k + 4].eq_ignore_ascii_case(b"url(") {
                                if let Some((u, next_k)) = extract_css_url_arg(block, k + 4) {
                                    if let Some(resolved) = resolve_http_url(&base, u) {
                                        let end = resolved.find(['?', '#']).unwrap_or(resolved.len());
                                        let path = resolved[..end].as_bytes();
                                        let ends_ci = |sfx: &[u8]| {
                                            path.len() >= sfx.len()
                                                && path[path.len() - sfx.len()..]
                                                    .eq_ignore_ascii_case(sfx)
                                        };
                                        // Skip legacy IE .eot and iOS .svg font fallbacks.
                                        if !ends_ci(b".eot") && !ends_ci(b".svg") {
                                            if ends_ci(b".woff2") {
                                                woff2_urls.push(resolved);
                                            } else {
                                                other_urls.push(resolved);
                                            }
                                        }
                                    }
                                    k = next_k;
                                    continue;
                                }
                            }
                            k += 1;
                        }
                        let chosen = if !woff2_urls.is_empty() {
                            woff2_urls
                        } else {
                            other_urls
                        };
                        for resolved in chosen {
                            if seen.insert(resolved.clone()) {
                                let entry = DiscoveredResource {
                                    entry_type: ENTRY_FONT,
                                    url: resolved.clone(),
                                    crossorigin: CrossOriginMode::None,
                                    is_module: false,
                                };
                                if is_latin_font_face_block(block, &resolved) {
                                    latin_fonts.push(entry);
                                } else {
                                    other_fonts.push(entry);
                                }
                            }
                        }
                    }
                    decl_start = j;
                    i = j;
                    continue;
                }
            }
        } else if (flags & (FLAG_ICONS | FLAG_FONTS)) != 0
            && image_set_fn_len(bytes, i) != 0
        {
            let fn_len = image_set_fn_len(bytes, i);
            i = parse_image_set_items(
                &clean,
                i + fn_len,
                &base,
                flags,
                max_items,
                &mut out,
                &mut seen,
            );
            continue;
        } else if (flags & (FLAG_ICONS | FLAG_FONTS)) != 0
            && i + 4 <= bytes.len()
            && bytes[i..i + 4].eq_ignore_ascii_case(b"url(")
            && is_css_fn_boundary(bytes, i)
        {
            let in_img_ctx = current_css_prop(&clean, decl_start, i)
                .is_some_and(|p| is_image_css_property(&p));
            if let Some((u, next_i)) = extract_css_url_arg(&clean, i + 4) {
                if let Some(resolved) = resolve_http_url(&base, u) {
                    if let Some(et) = classify_css_url_asset_with_context(&resolved, flags, in_img_ctx) {
                        push_res(&mut out, &mut seen, et, resolved);
                    }
                }
                i = next_i;
                continue;
            }
        }
        i += 1;
    }

    // Emit latin @font-face subsets before non-latin subsets while preserving max_items cap.
    if !latin_fonts.is_empty() || !other_fonts.is_empty() {
        let mut combined = Vec::with_capacity((out.len() + latin_fonts.len() + other_fonts.len()).min(max_items));
        let mut css_imports = Vec::new();
        let mut rest_assets = Vec::new();
        for r in out {
            if r.entry_type == ENTRY_CSS {
                css_imports.push(r);
            } else {
                rest_assets.push(r);
            }
        }
        for r in css_imports
            .into_iter()
            .chain(latin_fonts)
            .chain(other_fonts)
            .chain(rest_assets)
        {
            if combined.len() >= max_items {
                break;
            }
            combined.push(r);
        }
        return combined;
    }

    // Emit latin @font-face subsets before non-latin subsets while preserving max_items cap.
    if !latin_fonts.is_empty() || !other_fonts.is_empty() {
        let mut combined = Vec::with_capacity(
            (out.len() + latin_fonts.len() + other_fonts.len()).min(max_items),
        );
        let mut css_imports = Vec::new();
        let mut rest_assets = Vec::new();
        for r in out {
            if r.entry_type == ENTRY_CSS {
                css_imports.push(r);
            } else {
                rest_assets.push(r);
            }
        }
        for r in css_imports
            .into_iter()
            .chain(latin_fonts)
            .chain(other_fonts)
            .chain(rest_assets)
        {
            if combined.len() >= max_items {
                break;
            }
            combined.push(r);
        }
        return combined;
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_discovery_scans_inline_style_background_svg_and_mask_icon() {
        let html = br##"<html><head>
            <link rel="mask-icon" href="/safari-pinned.svg" color="#ff0000">
            <link rel="stylesheet" href="/app.css" crossorigin="anonymous">
            <script type="module" src="/esm.mjs"></script>
            <script src="/cred.js" crossorigin="use-credentials"></script>
        </head>
        <body background="/legacy-bg.png">
            <div style="background-image: url('/hero.webp'); mask-image: url(https://yt3.ggpht.com/avatar123)"></div>
            <svg><image href="/svg-img.png" /><use xlink:href="/icons.svg#arrow" /></svg>
        </body></html>"##;

        let res = discover_html_subresources(
            html,
            "https://example.com/page",
            FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            64,
        );
        let has_url = |u: &str| res.iter().any(|r| r.url == u);
        assert!(has_url("https://example.com/safari-pinned.svg"));
        assert!(has_url("https://example.com/legacy-bg.png"));
        assert!(has_url("https://example.com/hero.webp"));
        assert!(has_url("https://yt3.ggpht.com/avatar123"));
        assert!(has_url("https://example.com/svg-img.png"));
        assert!(has_url("https://example.com/icons.svg"));

        let css_res = res.iter().find(|r| r.url == "https://example.com/app.css").unwrap();
        assert_eq!(css_res.crossorigin, CrossOriginMode::Anonymous);
        assert!(!css_res.is_module);

        let mod_res = res.iter().find(|r| r.url == "https://example.com/esm.mjs").unwrap();
        assert!(mod_res.is_module);

        let cred_res = res.iter().find(|r| r.url == "https://example.com/cred.js").unwrap();
        assert_eq!(cred_res.crossorigin, CrossOriginMode::UseCredentials);
        assert!(!cred_res.is_module);
    }

    #[test]
    fn css_discovery_keeps_extensionless_cdns_and_parses_image_set() {
        let css = br#"
        .avatar { background-image: url("https://yt3.ggpht.com/ytc/AIdro_kXYZ"); }
        .photo { background: url(https://lh3.googleusercontent.com/abc123); }
        .next { list-style-image: url("/_next/image?url=%2Fhero.png&w=640&q=75"); }
        .mask { mask-image: url(/api/mask?id=9); }
        .icon::before { content: url(/api/badge); }
        .set {
            background-image: image-set(
                "https://lh3.googleusercontent.com/set1" 1x,
                "https://yt3.ggpht.com/set2" 2x,
                url("/fallback-set") type("image/webp") 3x
            );
        }
        "#;
        let res = discover_css_subresources(
            css,
            "https://example.com/static/main.css",
            FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            32,
        );
        let urls: Vec<&str> = res.iter().map(|r| r.url.as_str()).collect();
        assert!(urls.contains(&"https://yt3.ggpht.com/ytc/AIdro_kXYZ"));
        assert!(urls.contains(&"https://lh3.googleusercontent.com/abc123"));
        assert!(urls.contains(&"https://example.com/_next/image?url=%2Fhero.png&w=640&q=75"));
        assert!(urls.contains(&"https://example.com/api/mask?id=9"));
        assert!(urls.contains(&"https://example.com/api/badge"));
        assert!(urls.contains(&"https://lh3.googleusercontent.com/set1"));
        assert!(urls.contains(&"https://yt3.ggpht.com/set2"));
        assert!(urls.contains(&"https://example.com/fallback-set"));
        assert!(!urls.iter().any(|u| u.contains("image/webp")));
    }

    #[test]
    fn srcset_comma_urls_sizes_picture_skips_and_priorities() {
        let vp = ViewportHints {
            width: 800,
            height: 600,
            dpr: 1.0,
            screen_width: 800,
            screen_height: 600,
        };
        let ss = "/cdn-cgi/image/w=400,q=80/https://example.com/a.jpg 400w, /cdn-cgi/image/w=800,q=80/https://example.com/a.jpg 800w, /cdn-cgi/image/w=1600,q=80/https://example.com/a.jpg 1600w";
        assert_eq!(
            select_srcset_candidate_with_sizes(ss, Some("50vw"), vp, "").as_deref(),
            Some("/cdn-cgi/image/w=400,q=80/https://example.com/a.jpg")
        );

        let html = br#"<html><head>
            <base href="https://example.com/base1/">
            <base href="https://evil.example/base2/">
            <link rel="stylesheet" media="print" href="print.css">
            <link rel="alternate stylesheet" href="alt.css">
            <link rel="manifest" href="manifest.webmanifest">
            <link rel="preload" as="image" imagesrcset="hero-400.webp 400w, hero-800.webp 800w" imagesizes="800px">
            <link rel="modulepreload" href="mod.mjs">
            <script src="app.js"></script>
        </head><body>
            <noscript><img src="noscript.png"></noscript>
            <template><img src="template.png"></template>
            <textarea><img src="textarea.png"></textarea>
            <picture>
                <source media="(prefers-color-scheme: dark)" type="image/avif" srcset="pic-dark.avif 1x">
                <source media="(prefers-color-scheme: light)" type="image/webp" srcset="pic-light.webp 1x">
                <img src="pic-fallback.jpg">
            </picture>
            <img src="body.png">
            <video poster="poster.jpg"></video>
        </body></html>"#;

        let res = discover_html_subresources_with_options(
            html,
            "https://example.com/page",
            FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            64,
            vp,
            "dark",
        );
        let urls: Vec<&str> = res.iter().map(|r| r.url.as_str()).collect();
        assert!(!urls.iter().any(|u| u.contains("evil.example")));
        assert!(!urls.iter().any(|u| u.contains("print.css") || u.contains("alt.css")));
        assert!(!urls.iter().any(|u| u.contains("noscript.png") || u.contains("template.png") || u.contains("textarea.png")));
        assert!(urls.contains(&"https://example.com/base1/manifest.webmanifest"));
        assert!(urls.contains(&"https://example.com/base1/hero-800.webp"));
        assert!(urls.contains(&"https://example.com/base1/pic-dark.avif"));
        assert!(!urls.iter().any(|u| u.contains("pic-light.webp") || u.contains("pic-fallback.jpg")));
        assert!(urls.contains(&"https://example.com/base1/poster.jpg"));

        // Scripts and modulepreload must appear before <img>.
        let mod_pos = urls.iter().position(|u| u.ends_with("/mod.mjs")).unwrap();
        let js_pos = urls.iter().position(|u| u.ends_with("/app.js")).unwrap();
        let img_pos = urls.iter().position(|u| u.ends_with("/body.png")).unwrap();
        assert!(mod_pos < img_pos && js_pos < img_pos);

        // Link header discovery
        let hdrs = vec![(
            "Link".into(),
            "</hdr.css>; rel=preload; as=style, </hdr.mjs>; rel=modulepreload; crossorigin".into(),
        )];
        let link_res = discover_link_header_subresources(
            &hdrs,
            "https://example.com/page",
            FLAG_CSS | FLAG_JS,
            16,
        );
        assert_eq!(link_res.len(), 2);
        assert_eq!(link_res[0].entry_type, ENTRY_CSS);
        assert_eq!(link_res[1].entry_type, ENTRY_JS);
        assert_eq!(link_res[1].crossorigin, CrossOriginMode::Anonymous);
        assert!(link_res[1].is_module);

        // CSS cursor, custom property, and latin font prioritization
        let css = br#"
        @font-face {
            font-family: "Inter";
            src: url("/fonts/cyrillic.woff2") format("woff2");
            unicode-range: U+0301, U+0400-045F;
        }
        @font-face {
            font-family: "Inter";
            src: url("/fonts/latin.woff2") format("woff2");
            unicode-range: U+0000-00FF;
        }
        :root { --bg: url(/api/custom-bg); }
        .cur { cursor: url(/api/cur), auto; }
        "#;
        let css_res = discover_css_subresources(
            css,
            "https://example.com/s.css",
            FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            16,
        );
        let css_urls: Vec<&str> = css_res.iter().map(|r| r.url.as_str()).collect();
        let lat_pos = css_urls.iter().position(|u| u.ends_with("/latin.woff2")).unwrap();
        let cyr_pos = css_urls.iter().position(|u| u.ends_with("/cyrillic.woff2")).unwrap();
        assert!(lat_pos < cyr_pos);
        assert!(css_urls.contains(&"https://example.com/api/custom-bg"));
        assert!(css_urls.contains(&"https://example.com/api/cur"));
    }

    #[test]
    fn estimate_sizes_handles_compound_media_and_trailing_calc() {
        let vp = ViewportHints {
            width: 1000,
            height: 800,
            dpr: 1.0,
            screen_width: 1000,
            screen_height: 800,
        };
        let w1 = estimate_sizes_width_px(
            "(min-width: 600px) and (max-width: 1200px) calc(50vw - 20px), 100vw",
            vp,
            "light",
        );
        assert!((w1 - 480.0).abs() < 0.5, "expected 480px, got {w1}");

        let w2 = estimate_sizes_width_px("not all 100px, calc(100vw - 100px)", vp, "light");
        assert!((w2 - 900.0).abs() < 0.5, "expected 900px, got {w2}");

        let w3 = estimate_sizes_width_px("(max-width: 500px) 100vw, (min-width: 800px) 320px, 640px", vp, "light");
        assert!((w3 - 320.0).abs() < 0.5, "expected 320px, got {w3}");
    }
}
