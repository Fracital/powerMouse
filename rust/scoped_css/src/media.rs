//! CSS Media Queries Level 3 & Level 4 evaluator mirroring `evaluateMediaQuery` in `ScopedCSS.ts`.

use crate::rewrite::split_top_level_by_comma;
use crate::scanner::{is_css_space, strip_comments, trim_css};

#[derive(Debug, Clone, Copy)]
pub struct MediaEnv {
    pub width: f64,
    pub height: f64,
    pub dpr: f64,
    pub is_dark: bool,
    pub is_print: bool,
    pub reduced_motion: bool,
    pub forced_colors: bool,
    /// 0 = no-preference, 1 = more, 2 = less, 3 = custom
    pub prefers_contrast: u8,
    pub prefers_reduced_transparency: bool,
    pub inverted_colors: bool,
    /// 0 = srgb, 1 = p3, 2 = rec2020
    pub color_gamut: u8,
    pub hover_none: bool,
    pub any_hover_none: bool,
    /// 0 = fine, 1 = coarse, 2 = none
    pub pointer: u8,
    /// 0 = fine, 1 = coarse, 2 = none
    pub any_pointer: u8,
}

fn split_top_level_by_keyword<'a>(input: &'a str, keyword: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let bytes = input.as_bytes();
    let kw = keyword.as_bytes();
    let kw_len = kw.len();
    let len = bytes.len();
    let mut depth: u32 = 0;
    let mut start = 0;
    let mut i = 0;
    while i < len {
        let c = bytes[i];
        if c == b'(' {
            depth += 1;
            i += 1;
            continue;
        }
        if c == b')' {
            if depth > 0 {
                depth -= 1;
            }
            i += 1;
            continue;
        }
        if depth == 0
            && i + kw_len <= len
            && &bytes[i..i + kw_len] == kw
            && (i == 0 || is_css_space(bytes[i - 1]) || bytes[i - 1] == b')')
            && (i + kw_len == len || is_css_space(bytes[i + kw_len]) || bytes[i + kw_len] == b'(')
        {
            out.push(&input[start..i]);
            start = i + kw_len;
            i += kw_len;
            continue;
        }
        i += 1;
    }
    out.push(&input[start..]);
    out
}

fn strip_outer_parens(input: &str) -> Option<&str> {
    let s = trim_css(input);
    let b = s.as_bytes();
    if b.len() < 2 || b[0] != b'(' || b[b.len() - 1] != b')' {
        return None;
    }
    let mut depth: i32 = 0;
    for (i, &c) in b.iter().enumerate() {
        if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth -= 1;
            if depth == 0 && i < b.len() - 1 {
                return None;
            }
        }
    }
    if depth == 0 {
        Some(trim_css(&s[1..b.len() - 1]))
    } else {
        None
    }
}

fn parse_number_and_unit(s: &str, allow_neg: bool) -> Option<(f64, &str)> {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    if allow_neg && i < len && bytes[i] == b'-' {
        i += 1;
    }
    let dstart = i;
    while i < len && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let has_int = i > dstart;
    let mut has_frac = false;
    if i < len && bytes[i] == b'.' {
        let fstart = i + 1;
        let mut k = fstart;
        while k < len && bytes[k].is_ascii_digit() {
            k += 1;
        }
        if k > fstart {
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

fn parse_media_length_px(raw: &str) -> Option<f64> {
    let s = trim_css(raw);
    if s == "0" {
        return Some(0.0);
    }
    let (num, unit) = parse_number_and_unit(s, true)?;
    match unit {
        "" | "px" => Some(num),
        "em" | "rem" | "pc" => Some(num * 16.0),
        "pt" => Some((num * 96.0) / 72.0),
        "in" => Some(num * 96.0),
        "cm" => Some((num * 96.0) / 2.54),
        "mm" => Some((num * 96.0) / 25.4),
        _ => None,
    }
}

fn parse_media_ratio(raw: &str) -> Option<f64> {
    let s = trim_css(raw);
    if let Some(slash) = s.find('/') {
        let (num, u1) = parse_number_and_unit(trim_css(&s[..slash]), false)?;
        let (den, u2) = parse_number_and_unit(trim_css(&s[slash + 1..]), false)?;
        if u1.is_empty() && u2.is_empty() && den > 0.0 {
            return Some(num / den);
        }
        return None;
    }
    let (num, u) = parse_number_and_unit(s, false)?;
    if u.is_empty() && num >= 0.0 {
        Some(num)
    } else {
        None
    }
}

fn parse_media_resolution_dppx(raw: &str, allow_unitless: bool) -> Option<f64> {
    let s = trim_css(raw);
    let (num, unit) = parse_number_and_unit(s, false)?;
    if num < 0.0 {
        return None;
    }
    match unit {
        "" => {
            if allow_unitless {
                Some(num)
            } else {
                None
            }
        }
        "dppx" | "x" => Some(num),
        "dpi" => Some(num / 96.0),
        "dpcm" => Some((num * 2.54) / 96.0),
        _ => None,
    }
}

fn compare_media_numbers(lhs: f64, op: &str, rhs: f64) -> bool {
    let eps = 1e-6;
    match op {
        "<=" => lhs <= rhs + eps,
        ">=" => lhs + eps >= rhs,
        "<" => lhs < rhs - eps,
        ">" => lhs > rhs + eps,
        "=" => (lhs - rhs).abs() <= eps,
        _ => false,
    }
}

fn resolve_range_feature_metric(feature: &str, raw_value: &str, env: &MediaEnv) -> Option<(f64, f64)> {
    let dpr = if env.dpr > 0.0 { env.dpr } else { 1.0 };
    match feature {
        "width" | "device-width" => parse_media_length_px(raw_value).map(|t| (env.width, t)),
        "height" | "device-height" => parse_media_length_px(raw_value).map(|t| (env.height, t)),
        "aspect-ratio" | "device-aspect-ratio" => {
            if env.height <= 0.0 {
                return None;
            }
            parse_media_ratio(raw_value).map(|t| (env.width / env.height, t))
        }
        "resolution" => parse_media_resolution_dppx(raw_value, false).map(|t| (dpr, t)),
        "-webkit-device-pixel-ratio" => {
            parse_media_resolution_dppx(raw_value, true).map(|t| (dpr, t))
        }
        "color" => trim_css(raw_value)
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .map(|t| (8.0, t)),
        _ => None,
    }
}

fn is_lower_ident(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

/// Find comparison operators (`<=`, `>=`, `<`, `>`, `=`) in `inner`.
fn find_range_ops(inner: &str) -> Vec<(usize, usize, &str)> {
    let bytes = inner.as_bytes();
    let len = bytes.len();
    let mut ops = Vec::new();
    let mut i = 0;
    while i < len {
        if (bytes[i] == b'<' || bytes[i] == b'>') && i + 1 < len && bytes[i + 1] == b'=' {
            ops.push((i, i + 2, &inner[i..i + 2]));
            i += 2;
        } else if bytes[i] == b'<' || bytes[i] == b'>' || bytes[i] == b'=' {
            ops.push((i, i + 1, &inner[i..i + 1]));
            i += 1;
        } else {
            i += 1;
        }
    }
    ops
}

fn pointer_str(p: u8) -> &'static str {
    match p {
        1 => "coarse",
        2 => "none",
        _ => "fine",
    }
}

fn evaluate_media_feature(inner: &str, env: &MediaEnv) -> bool {
    let dpr = if env.dpr > 0.0 { env.dpr } else { 1.0 };
    let ops = find_range_ops(inner);

    // Double-bounded range: val1 op1 feat op2 val2
    if ops.len() == 2 && ops[0].2 != "=" && ops[1].2 != "=" {
        let left_val = trim_css(&inner[..ops[0].0]);
        let feat = trim_css(&inner[ops[0].1..ops[1].0]);
        let right_val = trim_css(&inner[ops[1].1..]);
        if !left_val.is_empty() && is_lower_ident(feat) && !right_val.is_empty() {
            if let (Some((a1, t1)), Some((a2, t2))) = (
                resolve_range_feature_metric(feat, left_val, env),
                resolve_range_feature_metric(feat, right_val, env),
            ) {
                return compare_media_numbers(t1, ops[0].2, a1)
                    && compare_media_numbers(a2, ops[1].2, t2);
            }
            return false;
        }
    }

    // Single-bounded range
    if ops.len() == 1 {
        let lhs = trim_css(&inner[..ops[0].0]);
        let rhs = trim_css(&inner[ops[0].1..]);
        if is_lower_ident(lhs) && !rhs.is_empty() {
            if let Some((actual, target)) = resolve_range_feature_metric(lhs, rhs, env) {
                return compare_media_numbers(actual, ops[0].2, target);
            }
            return false;
        }
        if !lhs.is_empty() && is_lower_ident(rhs) {
            if let Some((actual, target)) = resolve_range_feature_metric(rhs, lhs, env) {
                return compare_media_numbers(target, ops[0].2, actual);
            }
            return false;
        }
    }

    // Classic feature: value
    if let Some(colon_idx) = inner.find(':') {
        if colon_idx > 0 {
            let name = trim_css(&inner[..colon_idx]);
            let val = trim_css(&inner[colon_idx + 1..]);
            return match name {
                "min-width" | "min-device-width" => {
                    parse_media_length_px(val).is_some_and(|px| env.width >= px)
                }
                "max-width" | "max-device-width" => {
                    parse_media_length_px(val).is_some_and(|px| env.width <= px)
                }
                "width" | "device-width" => {
                    parse_media_length_px(val).is_some_and(|px| (env.width - px).abs() <= 1e-6)
                }
                "min-height" | "min-device-height" => {
                    parse_media_length_px(val).is_some_and(|px| env.height >= px)
                }
                "max-height" | "max-device-height" => {
                    parse_media_length_px(val).is_some_and(|px| env.height <= px)
                }
                "height" | "device-height" => {
                    parse_media_length_px(val).is_some_and(|px| (env.height - px).abs() <= 1e-6)
                }
                "min-aspect-ratio" | "min-device-aspect-ratio" => {
                    env.height > 0.0
                        && parse_media_ratio(val)
                            .is_some_and(|r| env.width / env.height >= r - 1e-6)
                }
                "max-aspect-ratio" | "max-device-aspect-ratio" => {
                    env.height > 0.0
                        && parse_media_ratio(val)
                            .is_some_and(|r| env.width / env.height <= r + 1e-6)
                }
                "aspect-ratio" | "device-aspect-ratio" => {
                    env.height > 0.0
                        && parse_media_ratio(val)
                            .is_some_and(|r| (env.width / env.height - r).abs() <= 1e-4)
                }
                "resolution" => parse_media_resolution_dppx(val, false)
                    .is_some_and(|t| (dpr - t).abs() <= 1e-4),
                "min-resolution" => parse_media_resolution_dppx(val, false)
                    .is_some_and(|t| dpr + 1e-6 >= t),
                "max-resolution" => parse_media_resolution_dppx(val, false)
                    .is_some_and(|t| dpr <= t + 1e-6),
                "-webkit-min-device-pixel-ratio" => parse_media_resolution_dppx(val, true)
                    .is_some_and(|t| dpr + 1e-6 >= t),
                "-webkit-max-device-pixel-ratio" => parse_media_resolution_dppx(val, true)
                    .is_some_and(|t| dpr <= t + 1e-6),
                "-webkit-device-pixel-ratio" => parse_media_resolution_dppx(val, true)
                    .is_some_and(|t| (dpr - t).abs() <= 1e-4),
                "prefers-color-scheme" => {
                    val == if env.is_dark { "dark" } else { "light" }
                }
                "orientation" => {
                    let actual = if env.width >= env.height {
                        "landscape"
                    } else {
                        "portrait"
                    };
                    val == actual
                }
                "forced-colors" => val == if env.forced_colors { "active" } else { "none" },
                "prefers-reduced-motion" => {
                    val == if env.reduced_motion {
                        "reduce"
                    } else {
                        "no-preference"
                    }
                }
                "prefers-contrast" => {
                    let actual = match env.prefers_contrast {
                        1 => "more",
                        2 => "less",
                        3 => "custom",
                        _ => "no-preference",
                    };
                    val == actual
                }
                "prefers-reduced-transparency" => {
                    val == if env.prefers_reduced_transparency {
                        "reduce"
                    } else {
                        "no-preference"
                    }
                }
                "inverted-colors" => {
                    val == if env.inverted_colors {
                        "inverted"
                    } else {
                        "none"
                    }
                }
                "pointer" => val == pointer_str(env.pointer),
                "any-pointer" => val == pointer_str(env.any_pointer),
                "hover" => val == if env.hover_none { "none" } else { "hover" },
                "any-hover" => val == if env.any_hover_none { "none" } else { "hover" },
                "color-gamut" => match val {
                    "srgb" => true,
                    "p3" => env.color_gamut >= 1,
                    "rec2020" => env.color_gamut >= 2,
                    _ => false,
                },
                "display-mode" => val == "browser",
                "scripting" => val == "enabled",
                "update" => val == "fast",
                _ => false,
            };
        }
    }

    // Boolean feature
    if is_lower_ident(inner) {
        return match inner {
            "color" => true,
            "hover" => !env.hover_none,
            "any-hover" => !env.any_hover_none,
            "pointer" => env.pointer != 2,
            "any-pointer" => env.any_pointer != 2,
            "width" | "device-width" => env.width > 0.0,
            "height" | "device-height" => env.height > 0.0,
            "aspect-ratio" | "device-aspect-ratio" => env.width > 0.0 && env.height > 0.0,
            "resolution" => dpr > 0.0,
            "prefers-reduced-motion" => env.reduced_motion,
            "forced-colors" => env.forced_colors,
            "prefers-contrast" => env.prefers_contrast != 0,
            "prefers-reduced-transparency" => env.prefers_reduced_transparency,
            "inverted-colors" => env.inverted_colors,
            "color-gamut" => true,
            _ => false,
        };
    }

    false
}

fn evaluate_media_condition(expr: &str, env: &MediaEnv) -> bool {
    let trimmed = trim_css(expr);
    if trimmed.is_empty() {
        return true;
    }

    let or_branches = split_top_level_by_keyword(trimmed, "or");
    if or_branches.len() > 1 {
        return or_branches
            .iter()
            .any(|b| evaluate_media_condition(b, env));
    }

    let and_terms = split_top_level_by_keyword(trimmed, "and");
    if and_terms.len() > 1 {
        return and_terms.iter().all(|t| evaluate_media_condition(t, env));
    }

    if trimmed.starts_with("not ") || trimmed.starts_with("not(") {
        return !evaluate_media_condition(trim_css(&trimmed[3..]), env);
    }

    match trimmed {
        "all" => return true,
        "screen" => return !env.is_print,
        "print" => return env.is_print,
        "speech" | "tty" | "tv" | "braille" => return false,
        _ => {}
    }

    if let Some(inner) = strip_outer_parens(trimmed) {
        if inner.is_empty() {
            return false;
        }
        if inner.starts_with('(')
            || inner.starts_with("not ")
            || inner.starts_with("not(")
            || split_top_level_by_keyword(inner, "or").len() > 1
            || split_top_level_by_keyword(inner, "and").len() > 1
        {
            return evaluate_media_condition(inner, env);
        }
        return evaluate_media_feature(inner, env);
    }

    false
}

fn evaluate_single_media(query: &str, env: &MediaEnv) -> bool {
    let trimmed = trim_css(query);
    if trimmed.is_empty() || trimmed == "all" {
        return true;
    }

    let without_only = if let Some(rest) = trimmed.strip_prefix("only ") {
        trim_css(rest)
    } else {
        trimmed
    };

    if let Some(rest_raw) = without_only.strip_prefix("not ") {
        let rest = trim_css(rest_raw);
        let is_media_type = ["all", "screen", "print", "speech", "tty", "tv", "braille"]
            .iter()
            .any(|&mt| {
                rest == mt
                    || (rest.starts_with(mt)
                        && rest.as_bytes().get(mt.len()).is_some_and(|&b| is_css_space(b)))
            });
        if is_media_type {
            return !evaluate_media_condition(rest, env);
        }
    }

    evaluate_media_condition(without_only, env)
}

pub fn evaluate_media_query(query: &str, env: &MediaEnv) -> bool {
    let stripped = strip_comments(query);
    let normalized = trim_css(&stripped).to_ascii_lowercase();
    if normalized.is_empty() || normalized == "all" {
        return true;
    }
    for part in split_top_level_by_comma(&normalized) {
        let trimmed = trim_css(part);
        if trimmed.is_empty() {
            continue;
        }
        if evaluate_single_media(trimmed, env) {
            return true;
        }
    }
    false
}
