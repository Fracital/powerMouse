//! Full two-pass stylesheet scoper mirroring `scopeCSS()` in `src/vdom/ScopedCSS.ts`.
//! Streams output directly into `css`, `font_faces_css`, and `properties_css` with
//! exact UTF-8 byte offsets for URL patches in a single pass.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::media::{MediaEnv, evaluate_media_query};
use crate::parser::{CssDeclaration, CssRule, parse_stylesheet_clean};
use crate::rewrite::{
    UrlPatch, build_paren_close_map, classify_root_selectors, extract_font_size_from_shorthand,
    extract_import_url,
    namespace_custom_properties_in_container_prelude,
    namespace_custom_properties_in_keyframes_block, namespace_custom_properties_in_value,
    namespace_custom_property_name, needs_keyframe_quotes, remap_root_selector,
    remap_scope_prelude, remap_shadow_root_selector, resolve_root_font_size_for_rem,
    rewrite_animation_value, rewrite_font_family_value, rewrite_font_shorthand_value,
    scope_rem_units_in_value, scope_viewport_units_in_value, split_top_level_by_comma,
    unquote_font_family, write_value_with_urls,
};
use crate::scanner::{
    contains_ascii_ignore_case, decode_css_escapes, is_ident_char, is_unsafe_css_url,
    match_ascii_lower_at, push_escape_closing_style, strip_comments, trim_css,
};

fn has_format_arg(part: &str, targets: &[&str]) -> bool {
    let bytes = part.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i + 7 <= len {
        if (i == 0 || !is_ident_char(bytes[i - 1])) && match_ascii_lower_at(bytes, i, b"format(")
        {
            let mut j = i + 7;
            let mut quote: u8 = 0;
            while j < len {
                let c = bytes[j];
                if quote != 0 {
                    if c == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if c == quote {
                        quote = 0;
                    }
                } else if c == b'"' || c == b'\'' {
                    quote = c;
                } else if c == b')' {
                    break;
                }
                j += 1;
            }
            if j < len {
                let inner = unquote_font_family(trim_css(&part[i + 7..j]));
                if targets.iter().any(|t| inner.eq_ignore_ascii_case(t)) {
                    return true;
                }
                i = j + 1;
                continue;
            }
            // No closing ')' exists anywhere in the remainder of `part`.
            break;
        }
        i += 1;
    }
    false
}

fn has_url_ext(part: &str, exts: &[&str]) -> bool {
    let bytes = part.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i + 4 <= len {
        if (i == 0 || !is_ident_char(bytes[i - 1])) && match_ascii_lower_at(bytes, i, b"url(") {
            let mut j = i + 4;
            let mut quote: u8 = 0;
            while j < len {
                let c = bytes[j];
                if quote != 0 {
                    if c == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if c == quote {
                        quote = 0;
                    }
                } else if c == b'"' || c == b'\'' {
                    quote = c;
                } else if c == b')' {
                    break;
                }
                j += 1;
            }
            if j < len {
                let inner = unquote_font_family(trim_css(&part[i + 4..j]));
                let path = match inner.find(['?', '#']) {
                    Some(pos) => &inner[..pos],
                    None => inner,
                };
                for ext in exts {
                    if path.len() > ext.len()
                        && path[path.len() - ext.len()..].eq_ignore_ascii_case(ext)
                    {
                        return true;
                    }
                }
                i = j + 1;
                continue;
            }
            // No closing ')' exists anywhere in the remainder of `part`.
            break;
        }
        i += 1;
    }
    false
}

fn contains_ext_token_ci(value: &str, ext: &[u8]) -> bool {
    let bytes = value.as_bytes();
    let elen = ext.len();
    if bytes.len() < elen {
        return false;
    }
    let last = bytes.len() - elen;
    let mut i = 0;
    while i <= last {
        if bytes[i] == b'.' && bytes[i..i + elen].eq_ignore_ascii_case(ext) {
            let end = i + elen;
            if end == bytes.len()
                || matches!(
                    bytes[end],
                    b'?' | b'#' | b')' | b'\'' | b'"' | b' ' | b'\t' | b'\n' | b'\r'
                )
            {
                return true;
            }
            i = end;
        } else {
            i += 1;
        }
    }
    false
}

fn is_paul_irish_eot_src(value: &str) -> bool {
    contains_ext_token_ci(value, b".eot")
        && !contains_ext_token_ci(value, b".woff")
        && !contains_ext_token_ci(value, b".woff2")
}

fn ascii_lower_cow(s: &str) -> std::borrow::Cow<'_, str> {
    if s.bytes().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(s.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

fn prune_legacy_font_face_src(raw_value: &str) -> Option<String> {
    let mut modern: Vec<(&str, bool)> = Vec::with_capacity(4);
    let mut has_woff2 = false;
    for raw_part in split_top_level_by_comma(raw_value) {
        let part = trim_css(raw_part);
        if part.is_empty() {
            continue;
        }
        if has_format_arg(part, &["embedded-opentype", "svg"])
            || has_url_ext(part, &[".eot", ".svg"])
        {
            continue;
        }
        let woff2 = has_format_arg(part, &["woff2"]) || has_url_ext(part, &[".woff2"]);
        if woff2 {
            has_woff2 = true;
        }
        modern.push((part, woff2));
    }
    if modern.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(raw_value.len());
    if has_woff2 {
        for (part, woff2) in modern {
            let is_local = part.len() >= 6 && {
                let b = part.as_bytes();
                (b[0] | 32) == b'l'
                    && (b[1] | 32) == b'o'
                    && (b[2] | 32) == b'c'
                    && (b[3] | 32) == b'a'
                    && (b[4] | 32) == b'l'
                    && b[5] == b'('
            };
            if is_local || woff2 {
                if !out.is_empty() {
                    out.push_str(", ");
                }
                out.push_str(part);
            }
        }
    } else {
        for (part, _) in modern {
            if !out.is_empty() {
                out.push_str(", ");
            }
            out.push_str(part);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub struct ScopeConfig {
    pub prefix: String,
    pub html_class: String,
    pub body_class: String,
    pub namespace_custom_props: bool,
    pub scope_viewport_units: bool,
    pub scope_rem_units: bool,
    pub hoist_font_faces: bool,
    pub hoist_properties: bool,
    pub record_url_patches: bool,
    pub shadow_root_mode: bool,
    pub media_env: Option<MediaEnv>,
    pub shared_keyframes: HashMap<String, String>,
    pub shared_fonts: HashMap<String, String>,
}

pub struct ScopeOutput {
    pub css: String,
    pub font_faces_css: String,
    pub properties_css: String,
    pub imports: Vec<String>,
    pub new_keyframes: Vec<(String, String)>,
    pub new_fonts: Vec<(String, String)>,
    pub url_patches: Vec<UrlPatch>,
    pub has_media_rules: bool,
}

fn has_light_dark_func(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 11 {
        return false;
    }
    let limit = bytes.len() - 10;
    let mut i = 0;
    while i < limit {
        if (bytes[i] | 32) == b'l'
            && (i == 0 || !is_ident_char(bytes[i - 1]))
            && match_ascii_lower_at(bytes, i, b"light-dark(")
        {
            return true;
        }
        i += 1;
    }
    false
}

fn check_color_scheme_dual(value: &str) -> Option<bool> {
    let mut has_light = false;
    let mut has_dark = false;
    let mut has_only = false;
    for tok in value.split(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0C')) {
        if tok.eq_ignore_ascii_case("light") {
            has_light = true;
        } else if tok.eq_ignore_ascii_case("dark") {
            has_dark = true;
        } else if tok.eq_ignore_ascii_case("only") {
            has_only = true;
        }
    }
    if has_light && has_dark {
        Some(has_only)
    } else {
        None
    }
}

fn has_var_func(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 {
        return false;
    }
    let limit = bytes.len() - 3;
    let mut i = 0;
    while i < limit {
        if (bytes[i] | 32) == b'v'
            && (i == 0 || !is_ident_char(bytes[i - 1]))
            && match_ascii_lower_at(bytes, i, b"var(")
        {
            return true;
        }
        i += 1;
    }
    false
}

const MAX_VAR_DEPTH: u32 = 32;

/// Checks `color-scheme` values for dual `light dark` keywords both standalone
/// and inside `var(--name, light dark)` fallbacks. Returns `(has_dual, rewritten)`.
fn resolve_color_scheme_dual(
    value: &str,
    is_dark: Option<bool>,
) -> (bool, Option<Cow<'static, str>>) {
    resolve_color_scheme_dual_depth(value, is_dark, 0)
}

fn resolve_color_scheme_dual_depth(
    value: &str,
    is_dark: Option<bool>,
    var_depth: u32,
) -> (bool, Option<Cow<'static, str>>) {
    if var_depth >= MAX_VAR_DEPTH {
        return (false, None);
    }
    if !has_var_func(value) {
        if let Some(has_only) = check_color_scheme_dual(value) {
            let rewritten = is_dark.map(|dark| {
                Cow::Borrowed(match (has_only, dark) {
                    (true, true) => "only dark",
                    (true, false) => "only light",
                    (false, true) => "dark",
                    (false, false) => "light",
                })
            });
            return (true, rewritten);
        }
        return (false, None);
    }

    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut found_dual = false;
    let mut changed = false;
    let mut out = String::new();
    let mut last_copy = 0;
    let mut i = 0;
    let mut paren_close_map: Option<(usize, Vec<u32>)> = None;

    while i < len {
        let c = bytes[i];
        if c == b'"' || c == b'\'' {
            let q = c;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if i + 4 <= len
            && (i == 0 || !is_ident_char(bytes[i - 1]))
            && match_ascii_lower_at(bytes, i, b"var(")
        {
            let open_idx = i + 3;
            if let Some((base, ref map)) = paren_close_map {
                let cidx = map[open_idx - base];
                if cidx == u32::MAX {
                    i += 4;
                    continue;
                }
            }
            let mut depth = 1usize;
            let mut comma = None;
            let mut saw_close = false;
            let mut j = i + 4;
            let mut q: u8 = 0;
            while j < len && depth > 0 {
                let b = bytes[j];
                if q != 0 {
                    if b == b'\\' && j + 1 < len {
                        j += 2;
                        continue;
                    }
                    if b == q {
                        q = 0;
                    }
                    j += 1;
                    continue;
                }
                if b == b'"' || b == b'\'' {
                    q = b;
                } else if b == b'(' {
                    depth += 1;
                } else if b == b')' {
                    saw_close = true;
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                } else if b == b',' && depth == 1 && comma.is_none() {
                    comma = Some(j);
                }
                j += 1;
            }
            if depth == 0 {
                if let Some(comma_idx) = comma {
                    let fb_raw = &value[comma_idx + 1..j];
                    let lead_ws = fb_raw.len() - fb_raw.trim_start().len();
                    let fb_trimmed = fb_raw[lead_ws..].trim_end();
                    let fb_start = comma_idx + 1 + lead_ws;
                    let fb_end = fb_start + fb_trimmed.len();
                    let (sub_dual, sub_rewritten) =
                        resolve_color_scheme_dual_depth(fb_trimmed, is_dark, var_depth + 1);
                    if sub_dual {
                        found_dual = true;
                        if let Some(rep) = sub_rewritten {
                            out.push_str(&value[last_copy..fb_start]);
                            out.push_str(&rep);
                            last_copy = fb_end;
                            changed = true;
                        }
                    }
                }
                i = j + 1;
                continue;
            }
            // No closing ')' exists anywhere in the remainder of `value`.
            if !saw_close {
                break;
            }
            if paren_close_map.is_none() {
                paren_close_map = Some((open_idx, build_paren_close_map(bytes, open_idx)));
            }
            i += 4;
            continue;
        }
        i += 1;
    }

    if changed {
        out.push_str(&value[last_copy..]);
        (found_dual, Some(Cow::Owned(out)))
    } else {
        (found_dual, None)
    }
}

struct ScoperState {
    prefix: String,
    full_custom_prefix: String,
    html_sel: String,
    html_type_sel: String,
    body_type_sel: String,
    namespace_custom_props: bool,
    scope_viewport_units: bool,
    scope_rem_units: bool,
    hoist_font_faces: bool,
    hoist_properties: bool,
    record_url_patches: bool,
    shadow_root_mode: bool,
    media_env: Option<MediaEnv>,
    keyframes: HashMap<String, String>,
    fonts: HashMap<String, String>,
    new_keyframes: Vec<(String, String)>,
    new_fonts: Vec<(String, String)>,
    imports: Vec<String>,
    has_media_rules: bool,
    css: String,
    font_faces_css: String,
    properties_css: String,
    url_patches: Vec<UrlPatch>,
}

impl ScoperState {
    fn collect_names(&mut self, list: &[CssRule<'_>]) {
        for rule in list {
            match rule {
                CssRule::At(at) => {
                    if at.name == "import" {
                        if let Some(raw_url) = extract_import_url(at.prelude) {
                            if !raw_url.is_empty() && !is_unsafe_css_url(raw_url) {
                                let double_unsafe = raw_url.as_bytes().contains(&b'\\') && {
                                    let once = decode_css_escapes(raw_url, true);
                                    is_unsafe_css_url(&once)
                                };
                                if !double_unsafe {
                                    self.imports.push(raw_url.to_string());
                                }
                            }
                        }
                    } else if at.name == "keyframes" || at.name == "-webkit-keyframes" {
                        let name = unquote_font_family(trim_css(at.prelude));
                        if !name.is_empty() {
                            let existing = self.keyframes.get(name);
                            let already_mapped = existing.is_some_and(|v| {
                                v.len() == self.prefix.len() + 1 + name.len()
                                    && v.starts_with(self.prefix.as_str())
                                    && v.as_bytes()[self.prefix.len()] == b'-'
                                    && v[self.prefix.len() + 1..] == *name
                            });
                            if !already_mapped {
                                let mut mapped = String::with_capacity(self.prefix.len() + 1 + name.len());
                                mapped.push_str(&self.prefix);
                                mapped.push('-');
                                mapped.push_str(name);
                                self.keyframes.insert(name.to_string(), mapped.clone());
                                self.new_keyframes.push((name.to_string(), mapped));
                            }
                        }
                    } else if at.name == "font-face" {
                        if let Some(decls) = &at.declarations {
                            for d in decls {
                                if d.property == "font-family" {
                                    let family = unquote_font_family(d.value);
                                    if !family.is_empty() {
                                        let key = ascii_lower_cow(family);
                                        let existing = self.fonts.get(key.as_ref());
                                        let already_mapped = existing.is_some_and(|v| {
                                            v.len() == self.prefix.len() + 1 + family.len()
                                                && v.starts_with(self.prefix.as_str())
                                                && v.as_bytes()[self.prefix.len()] == b'-'
                                                && v[self.prefix.len() + 1..] == *family
                                        });
                                        if !already_mapped {
                                            let key_owned = key.into_owned();
                                            let mut mapped = String::with_capacity(self.prefix.len() + 1 + family.len());
                                            mapped.push_str(&self.prefix);
                                            mapped.push('-');
                                            mapped.push_str(family);
                                            self.fonts.insert(key_owned.clone(), mapped.clone());
                                            self.new_fonts.push((key_owned, mapped));
                                        }
                                    }
                                }
                            }
                        }
                    } else if let Some(block) = &at.block {
                        self.collect_names(block);
                    }
                }
                CssRule::Style(st) => {
                    if !st.nested_rules.is_empty() {
                        self.collect_names(&st.nested_rules);
                    }
                }
            }
        }
    }

    fn emit_decls(
        &mut self,
        decls: &[CssDeclaration<'_>],
        emit_root_rem_inline: bool,
        mut out_root_rem_decls: Option<&mut Vec<String>>,
    ) {
        let has_keyframes = !self.keyframes.is_empty();
        let has_fonts = !self.fonts.is_empty();

        for (di, d) in decls.iter().enumerate() {
            let prop = d.property.as_ref();
            let pb = prop.as_bytes();
            let is_custom_prop = pb.len() >= 2 && pb[0] == b'-' && pb[1] == b'-';
            let property: Cow<'_, str> = if self.namespace_custom_props && is_custom_prop {
                namespace_custom_property_name(prop, &self.full_custom_prefix)
            } else {
                Cow::Borrowed(prop)
            };

            let mut value: Cow<'_, str> = Cow::Borrowed(d.value);

            if !self.has_media_rules && has_light_dark_func(&value) {
                self.has_media_rules = true;
            }
            if prop == "color-scheme" {
                let (is_dual, rewritten) =
                    resolve_color_scheme_dual(&value, self.media_env.map(|e| e.is_dark));
                if is_dual {
                    self.has_media_rules = true;
                    if let Some(resolved) = rewritten {
                        value = resolved;
                    }
                }
            }

            if self.namespace_custom_props && value.contains("--") && value.contains('(') {
                if let Cow::Owned(s) =
                    namespace_custom_properties_in_value(&value, &self.full_custom_prefix)
                {
                    value = Cow::Owned(s);
                }
            }

            if self.scope_viewport_units {
                if let Cow::Owned(s) = scope_viewport_units_in_value(&value) {
                    value = Cow::Owned(s);
                }
            }

            let mut root_rem_decl = String::new();
            if self.scope_rem_units
                && (emit_root_rem_inline || out_root_rem_decls.is_some())
                && (prop == "font-size" || prop == "font")
            {
                let raw_fs = if prop == "font-size" {
                    Some(value.as_ref())
                } else {
                    extract_font_size_from_shorthand(&value)
                };
                if let Some(fs) = raw_fs {
                    if let Some(resolved_rem) = resolve_root_font_size_for_rem(fs) {
                        if d.important {
                            root_rem_decl.reserve(24 + resolved_rem.len());
                            root_rem_decl.push_str("--vdom-rem: ");
                            root_rem_decl.push_str(&resolved_rem);
                            root_rem_decl.push_str(" !important;");
                        } else {
                            root_rem_decl.reserve(13 + resolved_rem.len());
                            root_rem_decl.push_str("--vdom-rem: ");
                            root_rem_decl.push_str(&resolved_rem);
                            root_rem_decl.push(';');
                        }
                    }
                }
            }

            if self.scope_rem_units {
                if let Cow::Owned(s) =
                    scope_rem_units_in_value(&value, "var(--vdom-rem, 16px)")
                {
                    value = Cow::Owned(s);
                }
            }

            if has_keyframes
                && matches!(
                    prop,
                    "animation"
                        | "animation-name"
                        | "-webkit-animation"
                        | "-webkit-animation-name"
                )
            {
                if let Cow::Owned(s) = rewrite_animation_value(&value, &self.keyframes) {
                    value = Cow::Owned(s);
                }
            } else if has_fonts && prop == "font-family" {
                if let Cow::Owned(s) = rewrite_font_family_value(&value, &self.fonts) {
                    value = Cow::Owned(s);
                }
            } else if has_fonts && prop == "font" {
                if let Cow::Owned(s) = rewrite_font_shorthand_value(&value, &self.fonts) {
                    value = Cow::Owned(s);
                }
            } else if has_fonts
                && is_custom_prop
                && contains_ascii_ignore_case(pb, b"font")
            {
                if let Cow::Owned(s) = rewrite_font_family_value(&value, &self.fonts) {
                    value = Cow::Owned(s);
                }
            }

            if di > 0 {
                self.css.push(' ');
            }
            push_escape_closing_style(&mut self.css, &property);
            self.css.push_str(": ");
            write_value_with_urls(
                &mut self.css,
                0,
                0,
                &value,
                self.record_url_patches,
                &mut self.url_patches,
            );
            if d.important {
                self.css.push_str(" !important;");
            } else {
                self.css.push(';');
            }

            if !root_rem_decl.is_empty() {
                if emit_root_rem_inline {
                    self.css.push(' ');
                    push_escape_closing_style(&mut self.css, &root_rem_decl);
                } else if let Some(ref mut vec) = out_root_rem_decls {
                    vec.push(root_rem_decl);
                }
            }
        }
    }

    fn emit_rules(&mut self, list: &[CssRule<'_>]) -> bool {
        self.emit_rules_ctx(list, false, None, None)
    }

    fn emit_rules_ctx(
        &mut self,
        list: &[CssRule<'_>],
        inherited_root_rem_inline: bool,
        inherited_root_selectors: Option<&[String]>,
        mut inherited_root_rem_decls: Option<&mut Vec<String>>,
    ) -> bool {
        let mut emitted_any = false;

        for rule in list {
            match rule {
                CssRule::Style(st) => {
                    if emitted_any {
                        self.css.push('\n');
                    }
                    emitted_any = true;

                    let scoped_selector = if self.shadow_root_mode {
                        remap_shadow_root_selector(
                            st.selector_text,
                            &self.html_sel,
                            &self.html_type_sel,
                            &self.body_type_sel,
                        )
                    } else {
                        remap_root_selector(
                            st.selector_text,
                            &self.html_sel,
                            &self.html_type_sel,
                            &self.body_type_sel,
                        )
                    };
                    let (all_root, root_selectors): (bool, Vec<String>) =
                        if self.scope_rem_units && !self.shadow_root_mode {
                            let c = classify_root_selectors(&scoped_selector, &self.html_sel);
                            (
                                c.all_root,
                                c.root_selectors.into_iter().map(|s| s.to_string()).collect(),
                            )
                        } else {
                            (false, Vec::new())
                        };
                    let mut extra_root_rem_decls = Vec::new();
                    let need_extra = !all_root && !root_selectors.is_empty();

                    push_escape_closing_style(&mut self.css, &scoped_selector);
                    self.css.push_str(" { ");
                    let before_decls = self.css.len();
                    self.emit_decls(
                        &st.declarations,
                        all_root,
                        if need_extra {
                            Some(&mut extra_root_rem_decls)
                        } else {
                            None
                        },
                    );
                    let has_decls = self.css.len() > before_decls;

                    if !st.nested_rules.is_empty() {
                        let sep_pos = self.css.len();
                        if has_decls {
                            self.css.push(' ');
                        }
                        let nested_emitted = self.emit_rules_ctx(
                            &st.nested_rules,
                            all_root,
                            if need_extra {
                                Some(&root_selectors)
                            } else {
                                None
                            },
                            if need_extra {
                                Some(&mut extra_root_rem_decls)
                            } else {
                                None
                            },
                        );
                        if !nested_emitted && has_decls {
                            self.css.truncate(sep_pos);
                        }
                    }
                    self.css.push_str(" }");

                    if !extra_root_rem_decls.is_empty() {
                        self.css.push('\n');
                        for (i, sel) in root_selectors.iter().enumerate() {
                            if i > 0 {
                                self.css.push_str(", ");
                            }
                            push_escape_closing_style(&mut self.css, sel);
                        }
                        self.css.push_str(" { ");
                        for (i, decl) in extra_root_rem_decls.iter().enumerate() {
                            if i > 0 {
                                self.css.push(' ');
                            }
                            push_escape_closing_style(&mut self.css, decl);
                        }
                        self.css.push_str(" }");
                    }
                }
                CssRule::At(at) => {
                    if at.name == "import" {
                        continue;
                    } else if at.name == "keyframes" || at.name == "-webkit-keyframes" {
                        if emitted_any {
                            self.css.push('\n');
                        }
                        emitted_any = true;

                        let raw_name = unquote_font_family(trim_css(at.prelude));
                        let mapped = self
                            .keyframes
                            .get(raw_name)
                            .map(|s| s.as_str())
                            .unwrap_or(raw_name);
                        let mut raw_block: Cow<'_, str> =
                            Cow::Borrowed(at.raw_block.unwrap_or(""));
                        if !self.has_media_rules && has_light_dark_func(&raw_block) {
                            self.has_media_rules = true;
                        }
                        if self.namespace_custom_props {
                            if let Cow::Owned(s) = namespace_custom_properties_in_keyframes_block(
                                &raw_block,
                                &self.full_custom_prefix,
                            ) {
                                raw_block = Cow::Owned(s);
                            }
                        }
                        if self.scope_viewport_units {
                            if let Cow::Owned(s) = scope_viewport_units_in_value(&raw_block) {
                                raw_block = Cow::Owned(s);
                            }
                        }
                        if self.scope_rem_units {
                            if let Cow::Owned(s) =
                                scope_rem_units_in_value(&raw_block, "var(--vdom-rem, 16px)")
                            {
                                raw_block = Cow::Owned(s);
                            }
                        }
                        self.css.push('@');
                        self.css.push_str(&at.name);
                        self.css.push(' ');
                        if needs_keyframe_quotes(mapped) {
                            self.css.push('"');
                            push_escape_closing_style(&mut self.css, mapped);
                            self.css.push('"');
                        } else {
                            push_escape_closing_style(&mut self.css, mapped);
                        }
                        self.css.push_str(" { ");
                        write_value_with_urls(
                            &mut self.css,
                            0,
                            0,
                            &raw_block,
                            self.record_url_patches,
                            &mut self.url_patches,
                        );
                        self.css.push_str(" }");
                    } else if at.name == "font-face" && at.declarations.is_some() {
                        let decls = at.declarations.as_ref().unwrap();
                        if !self.font_faces_css.is_empty() {
                            self.font_faces_css.push('\n');
                        }
                        let font_start = self.font_faces_css.len();
                        let patch_start = self.url_patches.len();

                        let mut last_src_index: Option<usize> = None;
                        for (di, d) in decls.iter().enumerate() {
                            if d.property == "src" {
                                last_src_index = Some(di);
                            }
                        }

                        self.font_faces_css.push_str("@font-face { ");
                        let mut emitted_decl = false;
                        for (di, d) in decls.iter().enumerate() {
                            if d.property == "src" {
                                if last_src_index.is_some_and(|last| di < last)
                                    && is_paul_irish_eot_src(d.value)
                                {
                                    continue;
                                }
                                let Some(pruned) = prune_legacy_font_face_src(d.value) else {
                                    continue;
                                };
                                if emitted_decl {
                                    self.font_faces_css.push(' ');
                                }
                                emitted_decl = true;
                                self.font_faces_css.push_str("src: ");
                                write_value_with_urls(
                                    &mut self.font_faces_css,
                                    1,
                                    1,
                                    &pruned,
                                    self.record_url_patches,
                                    &mut self.url_patches,
                                );
                                if d.important {
                                    self.font_faces_css.push_str(" !important;");
                                } else {
                                    self.font_faces_css.push(';');
                                }
                                continue;
                            }
                            if emitted_decl {
                                self.font_faces_css.push(' ');
                            }
                            emitted_decl = true;
                            push_escape_closing_style(&mut self.font_faces_css, &d.property);
                            self.font_faces_css.push_str(": ");
                            if d.property == "font-family" {
                                let family = unquote_font_family(d.value);
                                let key = ascii_lower_cow(family);
                                if let Some(mapped) = self.fonts.get(key.as_ref()) {
                                    self.font_faces_css.push('"');
                                    push_escape_closing_style(&mut self.font_faces_css, mapped);
                                    self.font_faces_css.push('"');
                                } else {
                                    write_value_with_urls(
                                        &mut self.font_faces_css,
                                        1,
                                        1,
                                        d.value,
                                        self.record_url_patches,
                                        &mut self.url_patches,
                                    );
                                }
                            } else {
                                write_value_with_urls(
                                    &mut self.font_faces_css,
                                    1,
                                    1,
                                    d.value,
                                    self.record_url_patches,
                                    &mut self.url_patches,
                                );
                            }
                            if d.important {
                                self.font_faces_css.push_str(" !important;");
                            } else {
                                self.font_faces_css.push(';');
                            }
                        }
                        self.font_faces_css.push_str(" }");

                        if !self.hoist_font_faces {
                            if emitted_any {
                                self.css.push('\n');
                            }
                            emitted_any = true;
                            let css_start = self.css.len();
                            self.css.push_str(&self.font_faces_css[font_start..]);
                            let patch_end = self.url_patches.len();
                            for pi in patch_start..patch_end {
                                let mut cloned = self.url_patches[pi].clone();
                                cloned.target = 0;
                                cloned.byte_offset =
                                    cloned.byte_offset - (font_start as u32) + (css_start as u32);
                                self.url_patches.push(cloned);
                            }
                        }
                    } else if at.name == "media"
                        && (at.block.is_some() || at.declarations.is_some())
                    {
                        self.has_media_rules = true;
                        if let Some(env) = self.media_env {
                            if !evaluate_media_query(at.prelude, &env) {
                                continue;
                            }
                            let sep_pos = self.css.len();
                            if emitted_any {
                                self.css.push('\n');
                            }
                            let body_start = self.css.len();
                            let has_decls = if let Some(decls) = &at.declarations {
                                self.emit_decls(
                                    decls,
                                    inherited_root_rem_inline,
                                    inherited_root_rem_decls.as_deref_mut(),
                                );
                                self.css.len() > body_start
                            } else {
                                false
                            };
                            let has_block = if let Some(block) = &at.block {
                                let b_sep = self.css.len();
                                if has_decls {
                                    self.css.push(' ');
                                }
                                let ok = self.emit_rules_ctx(
                                    block,
                                    inherited_root_rem_inline,
                                    inherited_root_selectors,
                                    inherited_root_rem_decls.as_deref_mut(),
                                );
                                if !ok && has_decls {
                                    self.css.truncate(b_sep);
                                }
                                ok
                            } else {
                                false
                            };
                            if has_decls || has_block {
                                emitted_any = true;
                            } else {
                                self.css.truncate(sep_pos);
                            }
                        } else {
                            if emitted_any {
                                self.css.push('\n');
                            }
                            emitted_any = true;
                            self.css.push_str("@media");
                            if !at.prelude.is_empty() {
                                self.css.push(' ');
                                push_escape_closing_style(&mut self.css, at.prelude);
                            }
                            self.css.push_str(" { ");
                            let body_start = self.css.len();
                            let mut local_extra_rem = Vec::new();
                            let has_decls = if let Some(decls) = &at.declarations {
                                self.emit_decls(
                                    decls,
                                    inherited_root_rem_inline,
                                    if inherited_root_selectors.is_some() {
                                        Some(&mut local_extra_rem)
                                    } else {
                                        None
                                    },
                                );
                                self.css.len() > body_start
                            } else {
                                false
                            };
                            let mut has_block = false;
                            if let Some(block) = &at.block {
                                let b_sep = self.css.len();
                                if has_decls {
                                    self.css.push(' ');
                                }
                                has_block = self.emit_rules_ctx(
                                    block,
                                    inherited_root_rem_inline,
                                    inherited_root_selectors,
                                    if inherited_root_selectors.is_some() {
                                        Some(&mut local_extra_rem)
                                    } else {
                                        None
                                    },
                                );
                                if !has_block && has_decls {
                                    self.css.truncate(b_sep);
                                }
                            }
                            if !local_extra_rem.is_empty() {
                                if let Some(sels) = inherited_root_selectors {
                                    if has_decls || has_block {
                                        self.css.push(' ');
                                    }
                                    for (i, sel) in sels.iter().enumerate() {
                                        if i > 0 {
                                            self.css.push_str(", ");
                                        }
                                        push_escape_closing_style(&mut self.css, sel);
                                    }
                                    self.css.push_str(" { ");
                                    for (i, decl) in local_extra_rem.iter().enumerate() {
                                        if i > 0 {
                                            self.css.push(' ');
                                        }
                                        push_escape_closing_style(&mut self.css, decl);
                                    }
                                    self.css.push_str(" }");
                                }
                            }
                            self.css.push_str(" }");
                        }
                    } else if at.block.is_some() || at.declarations.is_some() {
                        if emitted_any {
                            self.css.push('\n');
                        }
                        emitted_any = true;
                        let prelude: Cow<'_, str> = if at.name == "scope" && !at.prelude.is_empty()
                        {
                            remap_scope_prelude(
                                at.prelude,
                                &self.html_sel,
                                &self.html_type_sel,
                                &self.body_type_sel,
                            )
                        } else if at.name == "container"
                            && self.namespace_custom_props
                            && !at.prelude.is_empty()
                        {
                            namespace_custom_properties_in_container_prelude(
                                at.prelude,
                                &self.full_custom_prefix,
                            )
                        } else {
                            Cow::Borrowed(at.prelude)
                        };
                        self.css.push('@');
                        self.css.push_str(&at.name);
                        if !prelude.is_empty() {
                            self.css.push(' ');
                            push_escape_closing_style(&mut self.css, &prelude);
                        }
                        self.css.push_str(" { ");
                        let body_start = self.css.len();
                        let mut local_extra_rem = Vec::new();
                        let has_decls = if let Some(decls) = &at.declarations {
                            self.emit_decls(
                                decls,
                                inherited_root_rem_inline,
                                if inherited_root_selectors.is_some() {
                                    Some(&mut local_extra_rem)
                                } else {
                                    None
                                },
                            );
                            self.css.len() > body_start
                        } else {
                            false
                        };
                        let mut has_block = false;
                        if let Some(block) = &at.block {
                            let b_sep = self.css.len();
                            if has_decls {
                                self.css.push(' ');
                            }
                            has_block = self.emit_rules_ctx(
                                block,
                                inherited_root_rem_inline,
                                inherited_root_selectors,
                                if inherited_root_selectors.is_some() {
                                    Some(&mut local_extra_rem)
                                } else {
                                    None
                                },
                            );
                            if !has_block && has_decls {
                                self.css.truncate(b_sep);
                            }
                        }
                        if !local_extra_rem.is_empty() {
                            if let Some(sels) = inherited_root_selectors {
                                if has_decls || has_block {
                                    self.css.push(' ');
                                }
                                for (i, sel) in sels.iter().enumerate() {
                                    if i > 0 {
                                        self.css.push_str(", ");
                                    }
                                    push_escape_closing_style(&mut self.css, sel);
                                }
                                self.css.push_str(" { ");
                                for (i, decl) in local_extra_rem.iter().enumerate() {
                                    if i > 0 {
                                        self.css.push(' ');
                                    }
                                    push_escape_closing_style(&mut self.css, decl);
                                }
                                self.css.push_str(" }");
                            }
                        }
                        self.css.push_str(" }");
                    } else if let Some(raw_block_str) = at.raw_block {
                        let prelude_trimmed = trim_css(at.prelude);
                        let prelude: Cow<'_, str> = if self.namespace_custom_props
                            && at.name == "property"
                            && prelude_trimmed.starts_with("--")
                        {
                            namespace_custom_property_name(
                                prelude_trimmed,
                                &self.full_custom_prefix,
                            )
                        } else {
                            Cow::Borrowed(at.prelude)
                        };
                        let mut raw_block: Cow<'_, str> = Cow::Borrowed(raw_block_str);
                        if self.namespace_custom_props {
                            if let Cow::Owned(s) = namespace_custom_properties_in_value(
                                &raw_block,
                                &self.full_custom_prefix,
                            ) {
                                raw_block = Cow::Owned(s);
                            }
                        }
                        if self.scope_viewport_units {
                            if let Cow::Owned(s) = scope_viewport_units_in_value(&raw_block) {
                                raw_block = Cow::Owned(s);
                            }
                        }

                        if at.name == "property" {
                            if !self.properties_css.is_empty() {
                                self.properties_css.push('\n');
                            }
                            let prop_start = self.properties_css.len();
                            let patch_start = self.url_patches.len();

                            self.properties_css.push_str("@property ");
                            push_escape_closing_style(&mut self.properties_css, &prelude);
                            self.properties_css.push_str(" { ");
                            write_value_with_urls(
                                &mut self.properties_css,
                                2,
                                0,
                                &raw_block,
                                self.record_url_patches,
                                &mut self.url_patches,
                            );
                            self.properties_css.push_str(" }");

                            if !self.hoist_properties {
                                if emitted_any {
                                    self.css.push('\n');
                                }
                                emitted_any = true;
                                let css_start = self.css.len();
                                self.css.push_str(&self.properties_css[prop_start..]);
                                let patch_end = self.url_patches.len();
                                for pi in patch_start..patch_end {
                                    let mut cloned = self.url_patches[pi].clone();
                                    cloned.target = 0;
                                    cloned.byte_offset = cloned.byte_offset
                                        - (prop_start as u32)
                                        + (css_start as u32);
                                    self.url_patches.push(cloned);
                                }
                            }
                        } else {
                            if emitted_any {
                                self.css.push('\n');
                            }
                            emitted_any = true;
                            self.css.push('@');
                            self.css.push_str(&at.name);
                            if !prelude.is_empty() {
                                self.css.push(' ');
                                push_escape_closing_style(&mut self.css, &prelude);
                            }
                            self.css.push_str(" { ");
                            write_value_with_urls(
                                &mut self.css,
                                0,
                                0,
                                &raw_block,
                                self.record_url_patches,
                                &mut self.url_patches,
                            );
                            self.css.push_str(" }");
                        }
                    } else {
                        if emitted_any {
                            self.css.push('\n');
                        }
                        emitted_any = true;
                        self.css.push('@');
                        self.css.push_str(&at.name);
                        self.css.push(' ');
                        push_escape_closing_style(&mut self.css, at.prelude);
                        self.css.push(';');
                    }
                }
            }
        }

        emitted_any
    }
}

pub fn scope_css_core(raw_css: &str, config: ScopeConfig) -> ScopeOutput {
    let stripped = strip_comments(raw_css);
    let clean = decode_css_escapes(&stripped, false);
    let rules = parse_stylesheet_clean(&clean);

    let mut full_custom_prefix = String::with_capacity(config.prefix.len() + 3);
    full_custom_prefix.push_str("--");
    full_custom_prefix.push_str(&config.prefix);
    full_custom_prefix.push('-');

    let mut html_sel = String::with_capacity(config.html_class.len() + 1);
    html_sel.push('.');
    html_sel.push_str(&config.html_class);

    let mut html_type_sel = String::with_capacity(config.html_class.len() + 13);
    html_type_sel.push_str("div:where(.");
    html_type_sel.push_str(&config.html_class);
    html_type_sel.push(')');

    let mut body_type_sel = String::with_capacity(config.body_class.len() + 13);
    body_type_sel.push_str("div:where(.");
    body_type_sel.push_str(&config.body_class);
    body_type_sel.push(')');

    let mut state = ScoperState {
        prefix: config.prefix,
        full_custom_prefix,
        html_sel,
        html_type_sel,
        body_type_sel,
        namespace_custom_props: config.namespace_custom_props,
        scope_viewport_units: config.scope_viewport_units,
        scope_rem_units: config.scope_rem_units,
        hoist_font_faces: config.hoist_font_faces,
        hoist_properties: config.hoist_properties,
        record_url_patches: config.record_url_patches,
        shadow_root_mode: config.shadow_root_mode,
        media_env: config.media_env,
        keyframes: config.shared_keyframes,
        fonts: config.shared_fonts,
        new_keyframes: Vec::new(),
        new_fonts: Vec::new(),
        imports: Vec::new(),
        has_media_rules: false,
        css: String::with_capacity(clean.len() + 64),
        font_faces_css: String::new(),
        properties_css: String::new(),
        url_patches: Vec::new(),
    };

    state.collect_names(&rules);
    state.emit_rules(&rules);

    ScopeOutput {
        css: state.css,
        font_faces_css: state.font_faces_css,
        properties_css: state.properties_css,
        imports: state.imports,
        new_keyframes: state.new_keyframes,
        new_fonts: state.new_fonts,
        url_patches: state.url_patches,
        has_media_rules: state.has_media_rules,
    }
}
