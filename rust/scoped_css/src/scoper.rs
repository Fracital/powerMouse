//! Full two-pass stylesheet scoper mirroring `scopeCSS()` in `src/vdom/ScopedCSS.ts`.
//! Streams output directly into `css`, `font_faces_css`, and `properties_css` with
//! exact UTF-8 byte offsets for URL patches in a single pass.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::media::{MediaEnv, evaluate_media_query};
use crate::parser::{CssDeclaration, CssRule, parse_stylesheet_clean};
use crate::rewrite::{
    UrlPatch, classify_root_selectors, extract_font_size_from_shorthand, extract_import_url,
    has_rem_hint, namespace_custom_properties_in_value, namespace_custom_property_name,
    remap_root_selector, resolve_root_font_size_for_rem, rewrite_animation_value,
    rewrite_font_family_value, rewrite_font_shorthand_value, scope_rem_units_in_value,
    scope_viewport_units_in_value, unquote_font_family, write_value_with_urls,
};
use crate::scanner::{
    decode_css_escapes, is_unsafe_css_url, push_escape_closing_style, strip_comments, trim_css,
};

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

struct ScoperState {
    prefix: String,
    full_custom_prefix: String,
    html_sel: String,
    body_sel: String,
    namespace_custom_props: bool,
    scope_viewport_units: bool,
    scope_rem_units: bool,
    hoist_font_faces: bool,
    hoist_properties: bool,
    record_url_patches: bool,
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
                            if !raw_url.is_empty() && !is_unsafe_css_url(&raw_url) {
                                self.imports.push(raw_url);
                            }
                        }
                    } else if at.name == "keyframes" || at.name == "-webkit-keyframes" {
                        let name = unquote_font_family(trim_css(at.prelude));
                        if !name.is_empty() {
                            let mapped = format!("{}-{}", self.prefix, name);
                            if self.keyframes.get(name).map(|v| v.as_str()) != Some(mapped.as_str())
                            {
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
                                        let key = family.to_ascii_lowercase();
                                        let mapped = format!("{}-{}", self.prefix, family);
                                        if self.fonts.get(&key).map(|v| v.as_str())
                                            != Some(mapped.as_str())
                                        {
                                            self.fonts.insert(key.clone(), mapped.clone());
                                            self.new_fonts.push((key, mapped));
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

            if self.namespace_custom_props && value.contains("--") && value.contains('(') {
                if let Cow::Owned(s) =
                    namespace_custom_properties_in_value(&value, &self.full_custom_prefix)
                {
                    value = Cow::Owned(s);
                }
            }

            if self.scope_viewport_units && (value.contains('v') || value.contains('V')) {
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
                            root_rem_decl = format!("--stomp-rem: {} !important;", resolved_rem);
                        } else {
                            root_rem_decl = format!("--stomp-rem: {};", resolved_rem);
                        }
                    }
                }
            }

            if self.scope_rem_units && has_rem_hint(value.as_bytes()) {
                if let Cow::Owned(s) =
                    scope_rem_units_in_value(&value, "var(--stomp-rem, 16px)")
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
                && prop.to_ascii_lowercase().contains("font")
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
        let mut emitted_any = false;

        for rule in list {
            match rule {
                CssRule::Style(st) => {
                    if emitted_any {
                        self.css.push('\n');
                    }
                    emitted_any = true;

                    let scoped_selector =
                        remap_root_selector(st.selector_text, &self.html_sel, &self.body_sel);
                    let (all_root, root_selectors): (bool, Vec<String>) = if self.scope_rem_units {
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
                        let nested_emitted = self.emit_rules(&st.nested_rules);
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
                            .unwrap_or(raw_name)
                            .to_string();
                        let mut raw_block: Cow<'_, str> =
                            Cow::Borrowed(at.raw_block.unwrap_or(""));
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
                        if self.scope_rem_units {
                            if let Cow::Owned(s) =
                                scope_rem_units_in_value(&raw_block, "var(--stomp-rem, 16px)")
                            {
                                raw_block = Cow::Owned(s);
                            }
                        }
                        self.css.push('@');
                        self.css.push_str(&at.name);
                        self.css.push(' ');
                        push_escape_closing_style(&mut self.css, &mapped);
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

                        self.font_faces_css.push_str("@font-face { ");
                        for (di, d) in decls.iter().enumerate() {
                            if di > 0 {
                                self.font_faces_css.push(' ');
                            }
                            push_escape_closing_style(&mut self.font_faces_css, &d.property);
                            self.font_faces_css.push_str(": ");
                            if d.property == "font-family" {
                                let family = unquote_font_family(d.value);
                                let key = family.to_ascii_lowercase();
                                if let Some(mapped) = self.fonts.get(&key).cloned() {
                                    self.font_faces_css.push('"');
                                    push_escape_closing_style(&mut self.font_faces_css, &mapped);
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
                                self.emit_decls(decls, false, None);
                                self.css.len() > body_start
                            } else {
                                false
                            };
                            let has_block = if let Some(block) = &at.block {
                                let b_sep = self.css.len();
                                if has_decls {
                                    self.css.push(' ');
                                }
                                let ok = self.emit_rules(block);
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
                            let has_decls = if let Some(decls) = &at.declarations {
                                self.emit_decls(decls, false, None);
                                self.css.len() > body_start
                            } else {
                                false
                            };
                            if let Some(block) = &at.block {
                                let b_sep = self.css.len();
                                if has_decls {
                                    self.css.push(' ');
                                }
                                let ok = self.emit_rules(block);
                                if !ok && has_decls {
                                    self.css.truncate(b_sep);
                                }
                            }
                            self.css.push_str(" }");
                        }
                    } else if at.block.is_some() || at.declarations.is_some() {
                        if emitted_any {
                            self.css.push('\n');
                        }
                        emitted_any = true;
                        self.css.push('@');
                        self.css.push_str(&at.name);
                        if !at.prelude.is_empty() {
                            self.css.push(' ');
                            push_escape_closing_style(&mut self.css, at.prelude);
                        }
                        self.css.push_str(" { ");
                        let body_start = self.css.len();
                        let has_decls = if let Some(decls) = &at.declarations {
                            self.emit_decls(decls, false, None);
                            self.css.len() > body_start
                        } else {
                            false
                        };
                        if let Some(block) = &at.block {
                            let b_sep = self.css.len();
                            if has_decls {
                                self.css.push(' ');
                            }
                            let ok = self.emit_rules(block);
                            if !ok && has_decls {
                                self.css.truncate(b_sep);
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
                            self.css.push(' ');
                            push_escape_closing_style(&mut self.css, &prelude);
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

    let full_custom_prefix = format!("--{}-", config.prefix);
    let html_sel = format!(".{}", config.html_class);
    let body_sel = format!(".{}", config.body_class);

    let mut state = ScoperState {
        prefix: config.prefix,
        full_custom_prefix,
        html_sel,
        body_sel,
        namespace_custom_props: config.namespace_custom_props,
        scope_viewport_units: config.scope_viewport_units,
        scope_rem_units: config.scope_rem_units,
        hoist_font_faces: config.hoist_font_faces,
        hoist_properties: config.hoist_properties,
        record_url_patches: config.record_url_patches,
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
