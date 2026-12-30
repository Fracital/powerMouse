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

fn has_top_level_keyword(input: &str, keyword: &str) -> bool {
    let bytes = input.as_bytes();
    let kw = keyword.as_bytes();
    let kw_len = kw.len();
    let len = bytes.len();
    let mut depth: u32 = 0;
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
            return true;
        }
        i += 1;
    }
    false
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

const MAX_MEDIA_DEPTH: u32 = 32;

fn parse_calc_expr(input: &str) -> Option<f64> {
    struct CalcParser<'a> {
        bytes: &'a [u8],
        src: &'a str,
        pos: usize,
        depth: u32,
    }

    impl<'a> CalcParser<'a> {
        fn skip_ws(&mut self) {
            while self.pos < self.bytes.len() && is_css_space(self.bytes[self.pos]) {
                self.pos += 1;
            }
        }

        fn parse_add_sub(&mut self) -> Option<f64> {
            let mut left = self.parse_mul_div()?;
            loop {
                self.skip_ws();
                if self.pos >= self.bytes.len() {
                    break;
                }
                let op = self.bytes[self.pos];
                if op == b'+' || op == b'-' {
                    self.pos += 1;
                    let right = self.parse_mul_div()?;
                    left = if op == b'+' {
                        left + right
                    } else {
                        left - right
                    };
                } else {
                    break;
                }
            }
            Some(left)
        }

        fn parse_mul_div(&mut self) -> Option<f64> {
            let mut left = self.parse_unary()?;
            loop {
                self.skip_ws();
                if self.pos >= self.bytes.len() {
                    break;
                }
                let op = self.bytes[self.pos];
                if op == b'*' || op == b'/' {
                    self.pos += 1;
                    let right = self.parse_unary()?;
                    if op == b'/' {
                        if right == 0.0 || !right.is_finite() {
                            return None;
                        }
                        left /= right;
                    } else {
                        left *= right;
                    }
                } else {
                    break;
                }
            }
            Some(left)
        }

        fn parse_unary(&mut self) -> Option<f64> {
            self.skip_ws();
            if self.pos < self.bytes.len() {
                if self.bytes[self.pos] == b'+' {
                    self.pos += 1;
                    return self.parse_unary();
                }
                if self.bytes[self.pos] == b'-' {
                    self.pos += 1;
                    return Some(-self.parse_unary()?);
                }
            }
            self.parse_primary()
        }

        fn parse_primary(&mut self) -> Option<f64> {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return None;
            }
            if self.bytes[self.pos] == b'(' {
                if self.depth >= MAX_MEDIA_DEPTH {
                    return None;
                }
                self.depth += 1;
                self.pos += 1;
                let val = self.parse_add_sub();
                self.depth -= 1;
                let val = val?;
                self.skip_ws();
                if self.pos < self.bytes.len() && self.bytes[self.pos] == b')' {
                    self.pos += 1;
                    return Some(val);
                }
                return None;
            }
            // Nested math functions: calc(), min(), max(), clamp()
            let fn_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            if self.pos > fn_start {
                let fn_name = &self.src[fn_start..self.pos];
                if self.pos < self.bytes.len() && self.bytes[self.pos] == b'(' {
                    if self.depth >= MAX_MEDIA_DEPTH {
                        return None;
                    }
                    self.depth += 1;
                    self.pos += 1;
                    let mut args_stack = [0.0f64; 4];
                    let mut args_len = 0usize;
                    let mut args_heap: Vec<f64> = Vec::new();
                    loop {
                        let v = match self.parse_add_sub() {
                            Some(v) => v,
                            None => {
                                self.depth -= 1;
                                return None;
                            }
                        };
                        if args_heap.is_empty() && args_len < args_stack.len() {
                            args_stack[args_len] = v;
                            args_len += 1;
                        } else {
                            if args_heap.is_empty() {
                                args_heap.extend_from_slice(&args_stack[..args_len]);
                            }
                            args_heap.push(v);
                        }
                        self.skip_ws();
                        if self.pos >= self.bytes.len() {
                            self.depth -= 1;
                            return None;
                        }
                        if self.bytes[self.pos] == b',' {
                            self.pos += 1;
                            continue;
                        }
                        if self.bytes[self.pos] == b')' {
                            self.pos += 1;
                            break;
                        }
                        self.depth -= 1;
                        return None;
                    }
                    self.depth -= 1;
                    let args: &[f64] = if args_heap.is_empty() {
                        &args_stack[..args_len]
                    } else {
                        &args_heap
                    };
                    let val = match fn_name {
                        "calc" if args.len() == 1 => args[0],
                        "min" if !args.is_empty() => {
                            args.iter().copied().fold(f64::INFINITY, f64::min)
                        }
                        "max" if !args.is_empty() => {
                            args.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                        }
                        "clamp" if args.len() == 3 => args[1].min(args[2]).max(args[0]),
                        _ => return None,
                    };
                    return if val.is_finite() { Some(val) } else { None };
                }
                return None;
            }

            // Number with optional length unit
            let num_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
            let has_int = self.pos > num_start;
            let mut has_frac = false;
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b'.' {
                let fstart = self.pos + 1;
                let mut k = fstart;
                while k < self.bytes.len() && self.bytes[k].is_ascii_digit() {
                    k += 1;
                }
                if k > fstart {
                    has_frac = true;
                    self.pos = k;
                }
            }
            if !has_int && !has_frac {
                return None;
            }
            let num = self.src[num_start..self.pos].parse::<f64>().ok()?;
            let unit_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            let unit = &self.src[unit_start..self.pos];
            let factor = match unit {
                "" | "px" => 1.0,
                "em" | "rem" | "pc" => 16.0,
                "ch" => 8.0,
                "pt" => 96.0 / 72.0,
                "in" => 96.0,
                "cm" => 96.0 / 2.54,
                "mm" => 96.0 / 25.4,
                _ => return None,
            };
            let val = num * factor;
            if val.is_finite() { Some(val) } else { None }
        }
    }

    let mut parser = CalcParser {
        bytes: input.as_bytes(),
        src: input,
        pos: 0,
        depth: 0,
    };
    let val = parser.parse_add_sub()?;
    parser.skip_ws();
    if parser.pos == parser.bytes.len() && val.is_finite() {
        Some(val)
    } else {
        None
    }
}

fn parse_media_length_px(raw: &str) -> Option<f64> {
    let s = trim_css(raw);
    if s == "0" {
        return Some(0.0);
    }
    if (s.starts_with("calc(")
        || s.starts_with("min(")
        || s.starts_with("max(")
        || s.starts_with("clamp("))
        && s.ends_with(')')
    {
        return parse_calc_expr(s);
    }
    let (num, unit) = parse_number_and_unit(s, true)?;
    match unit {
        "" | "px" => Some(num),
        "em" | "rem" | "pc" => Some(num * 16.0),
        "ch" => Some(num * 8.0),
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

fn strip_leading_keyword<'a>(s: &'a str, kw: &str, allow_paren: bool) -> Option<&'a str> {
    let rest = s.strip_prefix(kw)?;
    let first = *rest.as_bytes().first()?;
    if is_css_space(first) || (allow_paren && first == b'(') {
        Some(trim_css(rest))
    } else {
        None
    }
}

fn evaluate_media_feature(inner: &str, env: &MediaEnv) -> Option<bool> {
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
                return Some(
                    compare_media_numbers(t1, ops[0].2, a1)
                        && compare_media_numbers(a2, ops[1].2, t2),
                );
            }
            return None;
        }
    }

    // Single-bounded range
    if ops.len() == 1 {
        let lhs = trim_css(&inner[..ops[0].0]);
        let rhs = trim_css(&inner[ops[0].1..]);
        if is_lower_ident(lhs) && !rhs.is_empty() {
            return resolve_range_feature_metric(lhs, rhs, env)
                .map(|(actual, target)| compare_media_numbers(actual, ops[0].2, target));
        }
        if !lhs.is_empty() && is_lower_ident(rhs) {
            return resolve_range_feature_metric(rhs, lhs, env)
                .map(|(actual, target)| compare_media_numbers(target, ops[0].2, actual));
        }
    }

    // Classic feature: value
    if let Some(colon_idx) = inner.find(':') {
        if colon_idx > 0 {
            let name = trim_css(&inner[..colon_idx]);
            let val = trim_css(&inner[colon_idx + 1..]);
            return match name {
                "min-width" | "min-device-width" => {
                    parse_media_length_px(val).map(|px| env.width >= px)
                }
                "max-width" | "max-device-width" => {
                    parse_media_length_px(val).map(|px| env.width <= px)
                }
                "width" | "device-width" => {
                    parse_media_length_px(val).map(|px| (env.width - px).abs() <= 1e-6)
                }
                "min-height" | "min-device-height" => {
                    parse_media_length_px(val).map(|px| env.height >= px)
                }
                "max-height" | "max-device-height" => {
                    parse_media_length_px(val).map(|px| env.height <= px)
                }
                "height" | "device-height" => {
                    parse_media_length_px(val).map(|px| (env.height - px).abs() <= 1e-6)
                }
                "min-aspect-ratio" | "min-device-aspect-ratio" => {
                    if env.height <= 0.0 {
                        return Some(false);
                    }
                    parse_media_ratio(val).map(|r| env.width / env.height >= r - 1e-6)
                }
                "max-aspect-ratio" | "max-device-aspect-ratio" => {
                    if env.height <= 0.0 {
                        return Some(false);
                    }
                    parse_media_ratio(val).map(|r| env.width / env.height <= r + 1e-6)
                }
                "aspect-ratio" | "device-aspect-ratio" => {
                    if env.height <= 0.0 {
                        return Some(false);
                    }
                    parse_media_ratio(val).map(|r| (env.width / env.height - r).abs() <= 1e-4)
                }
                "resolution" => {
                    parse_media_resolution_dppx(val, false).map(|t| (dpr - t).abs() <= 1e-4)
                }
                "min-resolution" => {
                    parse_media_resolution_dppx(val, false).map(|t| dpr + 1e-6 >= t)
                }
                "max-resolution" => {
                    parse_media_resolution_dppx(val, false).map(|t| dpr <= t + 1e-6)
                }
                "-webkit-min-device-pixel-ratio" => {
                    parse_media_resolution_dppx(val, true).map(|t| dpr + 1e-6 >= t)
                }
                "-webkit-max-device-pixel-ratio" => {
                    parse_media_resolution_dppx(val, true).map(|t| dpr <= t + 1e-6)
                }
                "-webkit-device-pixel-ratio" => {
                    parse_media_resolution_dppx(val, true).map(|t| (dpr - t).abs() <= 1e-4)
                }
                "prefers-color-scheme" => {
                    Some(val == if env.is_dark { "dark" } else { "light" })
                }
                "orientation" => {
                    let actual = if env.width >= env.height {
                        "landscape"
                    } else {
                        "portrait"
                    };
                    Some(val == actual)
                }
                "forced-colors" => Some(val == if env.forced_colors { "active" } else { "none" }),
                "prefers-reduced-motion" => Some(
                    val == if env.reduced_motion {
                        "reduce"
                    } else {
                        "no-preference"
                    },
                ),
                "prefers-contrast" => {
                    let actual = match env.prefers_contrast {
                        1 => "more",
                        2 => "less",
                        3 => "custom",
                        _ => "no-preference",
                    };
                    Some(val == actual)
                }
                "prefers-reduced-transparency" => Some(
                    val == if env.prefers_reduced_transparency {
                        "reduce"
                    } else {
                        "no-preference"
                    },
                ),
                "inverted-colors" => Some(
                    val == if env.inverted_colors {
                        "inverted"
                    } else {
                        "none"
                    },
                ),
                "pointer" => Some(val == pointer_str(env.pointer)),
                "any-pointer" => Some(val == pointer_str(env.any_pointer)),
                "hover" => Some(val == if env.hover_none { "none" } else { "hover" }),
                "any-hover" => Some(val == if env.any_hover_none { "none" } else { "hover" }),
                "color-gamut" => Some(match val {
                    "srgb" => true,
                    "p3" => env.color_gamut >= 1,
                    "rec2020" => env.color_gamut >= 2,
                    _ => false,
                }),
                "display-mode" => Some(val == "browser"),
                "scripting" => Some(val == "enabled"),
                "update" => Some(val == "fast"),
                _ => None,
            };
        }
    }

    // Boolean feature
    if is_lower_ident(inner) {
        return match inner {
            "color" => Some(true),
            "hover" => Some(!env.hover_none),
            "any-hover" => Some(!env.any_hover_none),
            "pointer" => Some(env.pointer != 2),
            "any-pointer" => Some(env.any_pointer != 2),
            "width" | "device-width" => Some(env.width > 0.0),
            "height" | "device-height" => Some(env.height > 0.0),
            "aspect-ratio" | "device-aspect-ratio" => Some(env.width > 0.0 && env.height > 0.0),
            "resolution" => Some(dpr > 0.0),
            "prefers-color-scheme" => Some(true),
            "prefers-reduced-motion" => Some(env.reduced_motion),
            "forced-colors" => Some(env.forced_colors),
            "prefers-contrast" => Some(env.prefers_contrast != 0),
            "prefers-reduced-transparency" => Some(env.prefers_reduced_transparency),
            "inverted-colors" => Some(env.inverted_colors),
            "color-gamut" => Some(true),
            _ => None,
        };
    }

    None
}

fn evaluate_media_condition(expr: &str, env: &MediaEnv) -> Option<bool> {
    evaluate_media_condition_depth(expr, env, 0)
}

fn evaluate_media_condition_depth(expr: &str, env: &MediaEnv, depth: u32) -> Option<bool> {
    if depth >= MAX_MEDIA_DEPTH {
        return None;
    }
    let trimmed = trim_css(expr);
    if trimmed.is_empty() {
        return Some(true);
    }

    if has_top_level_keyword(trimmed, "or") {
        let or_branches = split_top_level_by_keyword(trimmed, "or");
        if or_branches.len() > 1 {
            let mut saw_unknown = false;
            for b in &or_branches {
                match evaluate_media_condition_depth(b, env, depth + 1) {
                    Some(true) => return Some(true),
                    None => saw_unknown = true,
                    Some(false) => {}
                }
            }
            return if saw_unknown { None } else { Some(false) };
        }
    }

    if has_top_level_keyword(trimmed, "and") {
        let and_terms = split_top_level_by_keyword(trimmed, "and");
        if and_terms.len() > 1 {
            let mut saw_unknown = false;
            for t in &and_terms {
                match evaluate_media_condition_depth(t, env, depth + 1) {
                    Some(false) => return Some(false),
                    None => saw_unknown = true,
                    Some(true) => {}
                }
            }
            return if saw_unknown { None } else { Some(true) };
        }
    }

    if let Some(rest) = strip_leading_keyword(trimmed, "not", true) {
        return evaluate_media_condition_depth(rest, env, depth + 1).map(|b| !b);
    }

    match trimmed {
        "all" => return Some(true),
        "screen" => return Some(!env.is_print),
        "print" => return Some(env.is_print),
        "speech" | "tty" | "tv" | "braille" => return Some(false),
        _ => {}
    }

    if let Some(inner) = strip_outer_parens(trimmed) {
        if inner.is_empty() {
            return None;
        }
        if inner.starts_with('(')
            || strip_leading_keyword(inner, "not", true).is_some()
            || has_top_level_keyword(inner, "or")
            || has_top_level_keyword(inner, "and")
        {
            return evaluate_media_condition_depth(inner, env, depth + 1);
        }
        return evaluate_media_feature(inner, env);
    }

    None
}

fn evaluate_single_media(query: &str, env: &MediaEnv) -> bool {
    let trimmed = trim_css(query);
    if trimmed.is_empty() || trimmed == "all" {
        return true;
    }

    let without_only = strip_leading_keyword(trimmed, "only", false).unwrap_or(trimmed);

    if let Some(rest) = strip_leading_keyword(without_only, "not", false) {
        let is_media_type = ["all", "screen", "print", "speech", "tty", "tv", "braille"]
            .iter()
            .any(|&mt| {
                rest == mt
                    || (rest.starts_with(mt)
                        && rest.as_bytes().get(mt.len()).is_some_and(|&b| is_css_space(b)))
            });
        if is_media_type {
            return evaluate_media_condition(rest, env) == Some(false);
        }
    }

    evaluate_media_condition(without_only, env) == Some(true)
}

pub fn evaluate_media_query(query: &str, env: &MediaEnv) -> bool {
    let stripped = strip_comments(query);
    let trimmed = trim_css(&stripped);
    let normalized: std::borrow::Cow<'_, str> =
        if trimmed.as_bytes().iter().any(|b| b.is_ascii_uppercase()) {
            std::borrow::Cow::Owned(trimmed.to_ascii_lowercase())
        } else {
            std::borrow::Cow::Borrowed(trimmed)
        };
    if normalized.is_empty() || normalized == "all" {
        return true;
    }
    if !normalized.as_bytes().contains(&b',') {
        return evaluate_single_media(&normalized, env);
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
