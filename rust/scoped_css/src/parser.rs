//! Zero-copy CSS stylesheet & declaration parser mirroring `ScopedCSS.ts`.
//! All slices borrow directly from the comment-stripped, escape-decoded stylesheet buffer.

use crate::scanner::{is_css_space, is_ident_char, trim_css};

#[derive(Debug, Clone)]
pub struct CssDeclaration<'a> {
    pub property: std::borrow::Cow<'a, str>,
    pub value: &'a str,
    pub important: bool,
}

#[derive(Debug, Clone)]
pub struct CssStyleRule<'a> {
    pub selector_text: &'a str,
    pub declarations: Vec<CssDeclaration<'a>>,
    pub nested_rules: Vec<CssRule<'a>>,
}

#[derive(Debug, Clone)]
pub struct CssAtRule<'a> {
    pub name: std::borrow::Cow<'a, str>,
    pub prelude: &'a str,
    pub block: Option<Vec<CssRule<'a>>>,
    pub raw_block: Option<&'a str>,
    pub declarations: Option<Vec<CssDeclaration<'a>>>,
}

#[inline]
fn lower_cow<'a>(s: &'a str) -> std::borrow::Cow<'a, str> {
    if s.as_bytes().iter().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(s.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

#[derive(Debug, Clone)]
pub enum CssRule<'a> {
    Style(CssStyleRule<'a>),
    At(CssAtRule<'a>),
}

fn push_declaration<'a>(
    raw: &'a str,
    start: usize,
    end: usize,
    first_colon: Option<usize>,
    out: &mut Vec<CssDeclaration<'a>>,
) {
    let Some(colon) = first_colon else {
        return;
    };
    if colon < start {
        return;
    }
    let bytes = raw.as_bytes();
    let mut p_start = start;
    let mut p_end = colon;
    while p_start < p_end && is_css_space(bytes[p_start]) {
        p_start += 1;
    }
    while p_end > p_start && is_css_space(bytes[p_end - 1]) {
        p_end -= 1;
    }

    let mut v_start = colon + 1;
    let mut v_end = end;
    while v_start < v_end && is_css_space(bytes[v_start]) {
        v_start += 1;
    }
    while v_end > v_start && is_css_space(bytes[v_end - 1]) {
        v_end -= 1;
    }

    if p_end <= p_start {
        return;
    }

    let prop_raw = &raw[p_start..p_end];
    let p_bytes = prop_raw.as_bytes();
    let is_custom_prop = p_bytes.len() >= 2 && p_bytes[0] == b'-' && p_bytes[1] == b'-';

    if v_end <= v_start {
        if !is_custom_prop {
            return;
        }
        out.push(CssDeclaration {
            property: std::borrow::Cow::Borrowed(prop_raw),
            value: " ",
            important: false,
        });
        return;
    }

    let property = if is_custom_prop || !p_bytes.iter().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Borrowed(prop_raw)
    } else {
        std::borrow::Cow::Owned(prop_raw.to_ascii_lowercase())
    };

    let mut important = false;
    if v_end - v_start >= 10
        && (bytes[v_end - 1] | 32) == b't'
        && (bytes[v_end - 2] | 32) == b'n'
        && (bytes[v_end - 3] | 32) == b'a'
        && (bytes[v_end - 4] | 32) == b't'
        && (bytes[v_end - 5] | 32) == b'r'
        && (bytes[v_end - 6] | 32) == b'o'
        && (bytes[v_end - 7] | 32) == b'p'
        && (bytes[v_end - 8] | 32) == b'm'
        && (bytes[v_end - 9] | 32) == b'i'
    {
        let mut k = v_end - 10;
        loop {
            if is_css_space(bytes[k]) {
                if k == v_start {
                    break;
                }
                k -= 1;
            } else {
                if bytes[k] == b'!' {
                    important = true;
                    v_end = k;
                    while v_end > v_start && is_css_space(bytes[v_end - 1]) {
                        v_end -= 1;
                    }
                }
                break;
            }
        }
    }

    let final_value = if v_end <= v_start && is_custom_prop {
        " "
    } else {
        &raw[v_start..v_end]
    };
    out.push(CssDeclaration {
        property,
        value: final_value,
        important,
    });
}

pub fn parse_declarations_range<'a>(
    raw: &'a str,
    range_start: usize,
    range_end: usize,
) -> Vec<CssDeclaration<'a>> {
    let mut out = Vec::with_capacity(if range_end - range_start >= 24 { 4 } else { 1 });
    let bytes = raw.as_bytes();
    let mut start = range_start;
    let mut first_colon: Option<usize> = None;
    let mut quote: u8 = 0;
    let mut parens: u32 = 0;
    let mut i = range_start;

    while i < range_end {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' && i + 1 < range_end {
                i += 2;
                continue;
            } else if c == quote {
                quote = 0;
            } else if c == b':' && first_colon.is_none() {
                first_colon = Some(i);
            }
            i += 1;
            continue;
        }
        if c > b';' && c != b'\\' {
            i += 1;
            continue;
        }
        match c {
            b';' => {
                if parens == 0 {
                    push_declaration(raw, start, i, first_colon, &mut out);
                    start = i + 1;
                    first_colon = None;
                }
            }
            b':' => {
                if first_colon.is_none() {
                    first_colon = Some(i);
                }
            }
            b'\\' => {
                if i + 1 < range_end {
                    i += 2;
                    continue;
                }
            }
            b'"' | b'\'' => quote = c,
            b'(' => parens += 1,
            b')' => {
                if parens > 0 {
                    parens -= 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if start < range_end {
        push_declaration(raw, start, range_end, first_colon, &mut out);
    }
    out
}

#[inline]
fn is_custom_prop_prefix(bytes: &[u8], start: usize, end: usize) -> bool {
    let mut i = start;
    while i < end && is_css_space(bytes[i]) {
        i += 1;
    }
    i + 1 < end && bytes[i] == b'-' && bytes[i + 1] == b'-'
}

pub fn find_matching_brace(bytes: &[u8], open_idx: usize) -> usize {
    let mut depth: u32 = 1;
    let mut quote: u8 = 0;
    let len = bytes.len();
    let mut i = open_idx + 1;
    while i < len {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' && i + 1 < len {
                i += 2;
                continue;
            } else if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match c {
            b'\\' => {
                if i + 1 < len {
                    i += 2;
                    continue;
                }
            }
            b'"' | b'\'' => quote = c,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
        i += 1;
    }
    len
}

const MAX_PARSE_DEPTH: u32 = 64;

fn parse_style_body<'a>(
    raw: &'a str,
    open_brace_idx: usize,
    out: &mut Vec<CssDeclaration<'a>>,
    out_nested: &mut Vec<CssRule<'a>>,
    depth: u32,
) -> usize {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut start = open_brace_idx + 1;
    let mut first_colon: Option<usize> = None;
    let mut quote: u8 = 0;
    let mut parens: u32 = 0;
    let mut brace_depth: u32 = 1;
    let mut i = start;

    while i < len {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' && i + 1 < len {
                i += 2;
                continue;
            } else if c == quote {
                quote = 0;
            } else if c == b':' && first_colon.is_none() {
                first_colon = Some(i);
            }
            i += 1;
            continue;
        }
        if c == b'}' {
            brace_depth -= 1;
            if brace_depth == 0 {
                if start < i {
                    push_declaration(raw, start, i, first_colon, out);
                }
                return i;
            }
            i += 1;
            continue;
        }
        if c == b'{' {
            let is_custom_val = match first_colon {
                Some(fc) if fc >= start => is_custom_prop_prefix(bytes, start, fc),
                _ => false,
            };
            if brace_depth == 1 && parens == 0 && !is_custom_val {
                let mut head_start = start;
                let mut head_end = i;
                while head_start < head_end && is_css_space(bytes[head_start]) {
                    head_start += 1;
                }
                while head_end > head_start && is_css_space(bytes[head_end - 1]) {
                    head_end -= 1;
                }
                if head_end > head_start && bytes[head_start] == b'@' {
                    let mut name_end = head_start + 1;
                    while name_end < head_end && is_ident_char(bytes[name_end]) {
                        name_end += 1;
                    }
                    let at_name = lower_cow(&raw[head_start + 1..name_end]);
                    let prelude = trim_css(&raw[name_end..head_end]);
                    if depth < MAX_PARSE_DEPTH
                        && matches!(
                            at_name.as_ref(),
                            "media" | "supports" | "layer" | "container" | "scope" | "starting-style"
                        )
                    {
                        let mut child_decls = Vec::new();
                        let mut child_nested = Vec::new();
                        let close_idx = parse_style_body(
                            raw,
                            i,
                            &mut child_decls,
                            &mut child_nested,
                            depth + 1,
                        );
                        out_nested.push(CssRule::At(CssAtRule {
                            name: at_name,
                            prelude,
                            block: if child_nested.is_empty() {
                                None
                            } else {
                                Some(child_nested)
                            },
                            raw_block: None,
                            declarations: if child_decls.is_empty() {
                                None
                            } else {
                                Some(child_decls)
                            },
                        }));
                        start = close_idx + 1;
                        first_colon = None;
                        i = close_idx + 1;
                        continue;
                    }
                    let close_idx = find_matching_brace(bytes, i);
                    let inner = &raw[i + 1..close_idx];
                    out_nested.push(CssRule::At(CssAtRule {
                        name: at_name,
                        prelude,
                        block: None,
                        raw_block: Some(trim_css(inner)),
                        declarations: None,
                    }));
                    start = close_idx + 1;
                    first_colon = None;
                    i = close_idx + 1;
                    continue;
                }
                if head_end > head_start && depth < MAX_PARSE_DEPTH {
                    let mut child_decls = Vec::new();
                    let mut child_nested = Vec::new();
                    let close_idx =
                        parse_style_body(raw, i, &mut child_decls, &mut child_nested, depth + 1);
                    out_nested.push(CssRule::Style(CssStyleRule {
                        selector_text: &raw[head_start..head_end],
                        declarations: child_decls,
                        nested_rules: child_nested,
                    }));
                    start = close_idx + 1;
                    first_colon = None;
                    i = close_idx + 1;
                    continue;
                }
            }
            brace_depth += 1;
            i += 1;
            continue;
        }
        if c > b';' && c != b'\\' {
            i += 1;
            continue;
        }
        match c {
            b';' => {
                if parens == 0 && brace_depth == 1 {
                    push_declaration(raw, start, i, first_colon, out);
                    start = i + 1;
                    first_colon = None;
                }
            }
            b':' => {
                if first_colon.is_none() {
                    first_colon = Some(i);
                }
            }
            b'\\' => {
                if i + 1 < len {
                    i += 2;
                    continue;
                }
            }
            b'"' | b'\'' => quote = c,
            b'(' => parens += 1,
            b')' => {
                if parens > 0 {
                    parens -= 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if start < len {
        push_declaration(raw, start, len, first_colon, out);
    }
    len
}

pub fn parse_stylesheet_clean<'a>(clean: &'a str) -> Vec<CssRule<'a>> {
    parse_stylesheet_clean_depth(clean, 0)
}

fn parse_stylesheet_clean_depth<'a>(clean: &'a str, depth: u32) -> Vec<CssRule<'a>> {
    let bytes = clean.as_bytes();
    let len = bytes.len();
    let rules_cap = if len >= 1024 {
        (len / 96).min(256)
    } else if len >= 128 {
        4
    } else {
        0
    };
    let mut rules = Vec::with_capacity(rules_cap);
    let mut pos = 0;

    while pos < len {
        while pos < len && is_css_space(bytes[pos]) {
            pos += 1;
        }
        if pos >= len {
            break;
        }

        if bytes[pos] == b'@' {
            let mut i = pos + 1;
            while i < len && is_ident_char(bytes[i]) {
                i += 1;
            }
            let name = lower_cow(&clean[pos + 1..i]);
            let mut quote: u8 = 0;
            let mut j = i;
            while j < len {
                let c = bytes[j];
                if quote != 0 {
                    if c == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    } else if c == quote {
                        quote = 0;
                    }
                    j += 1;
                    continue;
                }
                if c == b'\\' && j + 1 < len {
                    j += 2;
                    continue;
                }
                if c == b'"' || c == b'\'' {
                    quote = c;
                } else if c == b';' || c == b'{' {
                    break;
                }
                j += 1;
            }

            let prelude = trim_css(&clean[i..j]);
            if j >= len || bytes[j] == b';' {
                rules.push(CssRule::At(CssAtRule {
                    name,
                    prelude,
                    block: None,
                    raw_block: None,
                    declarations: None,
                }));
                pos = j + 1;
                continue;
            }

            if name == "scope" && depth < MAX_PARSE_DEPTH {
                let mut child_decls = Vec::new();
                let mut child_nested = Vec::new();
                let close_idx =
                    parse_style_body(clean, j, &mut child_decls, &mut child_nested, depth + 1);
                pos = close_idx + 1;
                let block = if !child_nested.is_empty() || child_decls.is_empty() {
                    Some(child_nested)
                } else {
                    None
                };
                rules.push(CssRule::At(CssAtRule {
                    name,
                    prelude,
                    block,
                    raw_block: None,
                    declarations: if child_decls.is_empty() {
                        None
                    } else {
                        Some(child_decls)
                    },
                }));
                continue;
            }

            let close_idx = find_matching_brace(bytes, j);
            let inner = &clean[j + 1..close_idx];
            pos = close_idx + 1;

            if depth < MAX_PARSE_DEPTH
                && matches!(
                    name.as_ref(),
                    "media" | "supports" | "layer" | "container" | "starting-style"
                )
            {
                rules.push(CssRule::At(CssAtRule {
                    name,
                    prelude,
                    block: Some(parse_stylesheet_clean_depth(inner, depth + 1)),
                    raw_block: None,
                    declarations: None,
                }));
            } else if name == "font-face" || name == "page" {
                rules.push(CssRule::At(CssAtRule {
                    name,
                    prelude,
                    block: None,
                    raw_block: None,
                    declarations: Some(parse_declarations_range(clean, j + 1, close_idx)),
                }));
            } else {
                rules.push(CssRule::At(CssAtRule {
                    name,
                    prelude,
                    block: None,
                    raw_block: Some(trim_css(inner)),
                    declarations: None,
                }));
            }
            continue;
        }

        // Standard style rule: selector { declarations }
        let mut j = pos;
        let mut quote: u8 = 0;
        while j < len {
            let c = bytes[j];
            if quote != 0 {
                if c == b'\\' && j + 1 < len {
                    j += 2;
                    continue;
                } else if c == quote {
                    quote = 0;
                }
                j += 1;
                continue;
            }
            if c > b'{' {
                j += 1;
                continue;
            }
            if c == b'\\' && j + 1 < len {
                j += 2;
                continue;
            }
            if c == b'"' || c == b'\'' {
                quote = c;
            } else if c == b'{' {
                break;
            }
            j += 1;
        }
        if j >= len {
            break;
        }

        let sel_start = pos;
        let mut sel_end = j;
        while sel_end > sel_start && is_css_space(bytes[sel_end - 1]) {
            sel_end -= 1;
        }

        if sel_end > sel_start {
            let mut declarations = Vec::new();
            let mut nested_rules = Vec::new();
            let close_idx =
                parse_style_body(clean, j, &mut declarations, &mut nested_rules, depth + 1);
            pos = close_idx + 1;
            rules.push(CssRule::Style(CssStyleRule {
                selector_text: &clean[sel_start..sel_end],
                declarations,
                nested_rules,
            }));
        } else {
            pos = find_matching_brace(bytes, j) + 1;
        }
    }

    rules
}
