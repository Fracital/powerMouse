//! Pure-Rust WASM CSS scoper for STomp VDOM (`ScopedCSS.ts`).
//!
//! Single linear-memory ABI call per stylesheet:
//! - `alloc(len) -> *mut u8`
//! - `dealloc(ptr, len)`
//! - `scope_css(req_ptr, req_len) -> i32` (0 = ok, non-zero = malformed input)
//! - `out_ptr() -> *const u8`
//! - `out_len() -> usize`

pub mod media;
pub mod parser;
pub mod rewrite;
pub mod scoper;
pub mod scanner;

#[cfg(target_arch = "wasm32")]
use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;
use std::collections::HashMap;
#[cfg(target_arch = "wasm32")]
use std::slice;

use crate::media::MediaEnv;
use crate::scoper::{ScopeConfig, ScopeOutput, scope_css_core};

#[cfg(target_arch = "wasm32")]
thread_local! {
    static OUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    unsafe { std_alloc(layout) }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        unsafe { std_dealloc(ptr, layout) };
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
    OUT_BUF.with(|buf| buf.borrow().as_ptr())
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
    OUT_BUF.with(|buf| buf.borrow().len())
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    fn read_u32(&mut self) -> Option<u32> {
        let end = self.pos.checked_add(4)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
    }

    fn read_f64(&mut self) -> Option<f64> {
        let end = self.pos.checked_add(8)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(f64::from_le_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]))
    }

    fn read_str(&mut self) -> Option<&'a str> {
        let len = self.read_u32()? as usize;
        let end = self.pos.checked_add(len)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        std::str::from_utf8(slice).ok()
    }
}

#[inline]
fn write_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_str(out: &mut Vec<u8>, s: &str) {
    write_u32(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}

fn decode_and_scope(req: &[u8]) -> Option<ScopeOutput> {
    let mut r = Reader::new(req);
    let flags = r.read_u32()?;
    let namespace_custom_props = (flags & 1) != 0;
    let scope_viewport_units = (flags & 2) != 0;
    let scope_rem_units = (flags & 4) != 0;
    let hoist_font_faces = (flags & 8) != 0;
    let hoist_properties = (flags & 16) != 0;
    let has_media_env = (flags & 32) != 0;
    let record_url_patches = (flags & 64) != 0;
    let shadow_root_mode = (flags & 128) != 0;

    let media_env = if has_media_env {
        let width = r.read_f64()?;
        let height = r.read_f64()?;
        let dpr = r.read_f64()?;
        let mf = r.read_u8()?;
        let pf = r.read_u8()?;
        let gf = r.read_u8()?;
        Some(MediaEnv {
            width,
            height,
            dpr,
            is_dark: (mf & 1) != 0,
            is_print: (mf & 2) != 0,
            reduced_motion: (mf & 4) != 0,
            forced_colors: (mf & 8) != 0,
            prefers_contrast: (pf >> 4) & 3,
            prefers_reduced_transparency: ((pf >> 6) & 1) != 0,
            inverted_colors: ((pf >> 7) & 1) != 0,
            color_gamut: gf & 3,
            hover_none: ((mf >> 4) & 3) == 1,
            any_hover_none: ((mf >> 6) & 3) == 1,
            pointer: pf & 3,
            any_pointer: (pf >> 2) & 3,
        })
    } else {
        None
    };

    let prefix = r.read_str()?.to_string();
    let html_class = r.read_str()?.to_string();
    let body_class = r.read_str()?.to_string();

    let kf_count = r.read_u32()? as usize;
    let mut shared_keyframes = HashMap::with_capacity(kf_count.min(1024));
    for _ in 0..kf_count {
        let k = r.read_str()?.to_string();
        let v = r.read_str()?.to_string();
        shared_keyframes.insert(k, v);
    }

    let font_count = r.read_u32()? as usize;
    let mut shared_fonts = HashMap::with_capacity(font_count.min(1024));
    for _ in 0..font_count {
        let k = r.read_str()?.to_string();
        let v = r.read_str()?.to_string();
        shared_fonts.insert(k, v);
    }

    let css = r.read_str()?;

    let config = ScopeConfig {
        prefix,
        html_class,
        body_class,
        namespace_custom_props,
        scope_viewport_units,
        scope_rem_units,
        hoist_font_faces,
        hoist_properties,
        record_url_patches,
        shadow_root_mode,
        media_env,
        shared_keyframes,
        shared_fonts,
    };

    Some(scope_css_core(css, config))
}

fn encode_output(result: &ScopeOutput, out: &mut Vec<u8>) {
    out.clear();
    let est = 32
        + result.css.len()
        + result.font_faces_css.len()
        + result.properties_css.len()
        + result.imports.len() * 32
        + result.new_keyframes.len() * 32
        + result.new_fonts.len() * 32
        + result.url_patches.len() * 32;
    if out.capacity() < est {
        out.reserve(est - out.len());
    }
    let out_flags: u32 = if result.has_media_rules { 1 } else { 0 };
    write_u32(out, out_flags);
    write_str(out, &result.css);
    write_str(out, &result.font_faces_css);
    write_str(out, &result.properties_css);

    write_u32(out, result.imports.len() as u32);
    for imp in &result.imports {
        write_str(out, imp);
    }

    write_u32(out, result.new_keyframes.len() as u32);
    for (k, v) in &result.new_keyframes {
        write_str(out, k);
        write_str(out, v);
    }

    write_u32(out, result.new_fonts.len() as u32);
    for (k, v) in &result.new_fonts {
        write_str(out, k);
        write_str(out, v);
    }

    write_u32(out, result.url_patches.len() as u32);
    for p in &result.url_patches {
        out.push(p.target);
        out.push(p.is_font);
        write_u32(out, p.byte_offset);
        write_u32(out, p.byte_len);
        write_str(out, &p.raw_url);
    }
}

pub fn scope_css_into(req: &[u8], out: &mut Vec<u8>) -> bool {
    let Some(result) = decode_and_scope(req) else {
        out.clear();
        return false;
    };
    encode_output(&result, out);
    true
}

pub fn scope_css_binary(req: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    if scope_css_into(req, &mut out) {
        Some(out)
    } else {
        None
    }
}

#[cfg(target_arch = "wasm32")]
const MAX_RETAINED_OUT_CAP: usize = 256 * 1024;

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn scope_css(req_ptr: *const u8, req_len: usize) -> i32 {
    if req_ptr.is_null() || req_len == 0 {
        return 1;
    }
    let req = unsafe { slice::from_raw_parts(req_ptr, req_len) };
    let ok = OUT_BUF.with(|buf| {
        let mut out = buf.borrow_mut();
        if out.capacity() > MAX_RETAINED_OUT_CAP {
            *out = Vec::new();
        }
        scope_css_into(req, &mut out)
    });
    if ok { 0 } else { 2 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_cfg() -> ScopeConfig {
        ScopeConfig {
            prefix: "vdom-vp1".to_string(),
            html_class: "vdom-html".to_string(),
            body_class: "vdom-body".to_string(),
            namespace_custom_props: false,
            scope_viewport_units: false,
            scope_rem_units: true,
            hoist_font_faces: false,
            hoist_properties: false,
            record_url_patches: false,
            shadow_root_mode: false,
            media_env: None,
            shared_keyframes: HashMap::new(),
            shared_fonts: HashMap::new(),
        }
    }

    #[test]
    fn test_security_redteam_vectors() {
        let css = r#"
            :host-context(.host-dark) .leak { color: red; }
            :\68 ost-context(.escaped) .leak2 { color: blue; }
            .xss { content: "</style><script>alert(1)</script>"; }
            .jsurl { background: url(javascript:alert(1)); }
            .jsesc { background: url(\6a avascript:alert(1)); }
            .datahtml { background: url("data:text/html,<script>alert(1)</script>"); }
            .safeimg { background: url("data:image/png;base64,iVBOR"); }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(!out.css.contains(":host-context"));
        assert!(out.css.contains(":not(*) .leak"));
        assert!(out.css.contains(":not(*) .leak2"));
        assert!(!out.css.contains("</style>"));
        assert!(out.css.contains("<\\/style>"));
        assert!(!out.css.contains("javascript:"));
        assert!(!out.css.contains("data:text/html"));
        assert!(out.css.contains("url(\"data:,\")"));
        assert!(out.css.contains("url(\"data:image/png;base64,iVBOR\")"));
    }

    #[test]
    fn test_recaptcha_ie_hacks_and_keyframes() {
        let css = r#"
            * html .goog-inline-block { display: inline; }
            :first-child+html .goog-inline-block { display: inline; }
            body { margin: 0; }
            @keyframes rc-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
            .spinner { animation: rc-spin 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite; }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(out.css.contains("* :not(*) .goog-inline-block"));
        assert!(out.css.contains(":first-child+:not(*) .goog-inline-block"));
        assert!(out.css.contains("div:where(.vdom-body) { margin: 0; }"));
        assert!(out.css.contains("@keyframes vdom-vp1-rc-spin"));
        assert!(
            out.css
                .contains("animation: vdom-vp1-rc-spin 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;")
        );
    }

    #[test]
    fn test_youtube_rem_and_root_font_size() {
        let css = r#"
            html { font-size: 10px; }
            html:not(.style-scope) { font-size: 10px; }
            :root { font-size: 62.5%; }
            .title { font-size: 1.4rem; margin: -0.5rem calc(2rem + 4px); }
            @media (min-width: 60rem) { .wide { padding: 1rem; } }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(out.css.contains("div:where(.vdom-html) { font-size: 10px; --vdom-rem: 10px; }"));
        assert!(out.css.contains("div:where(.vdom-html):not(.style-scope) { font-size: 10px; --vdom-rem: 10px; }"));
        assert!(out.css.contains(".vdom-html { font-size: 62.5%; --vdom-rem: 10px; }"));
        assert!(out.css.contains("font-size: calc(1.4 * var(--vdom-rem, 16px));"));
        assert!(out.css.contains("calc(-0.5 * var(--vdom-rem, 16px))"));
        assert!(out.css.contains("calc(calc(2 * var(--vdom-rem, 16px)) + 4px)"));
        // @media prelude keeps raw 60rem intact!
        assert!(out.css.contains("@media (min-width: 60rem)"));
        assert!(out.css.contains("padding: calc(1 * var(--vdom-rem, 16px));"));
    }

    #[test]
    fn test_font_face_hoisting_and_url_patches() {
        let mut cfg = default_cfg();
        cfg.hoist_font_faces = true;
        cfg.record_url_patches = true;
        let css = r#"
            @font-face { font-family: "MyFont"; src: url("/fonts/my.woff2") format("woff2"); }
            .text { font-family: "MyFont", sans-serif; background: url(/img/bg.png); }
        "#;
        let out = scope_css_core(css, cfg);
        assert!(!out.css.contains("@font-face"));
        assert!(out.font_faces_css.contains("font-family: \"vdom-vp1-MyFont\";"));
        assert!(out.css.contains("font-family: \"vdom-vp1-MyFont\", sans-serif;"));
        assert_eq!(out.url_patches.len(), 2);
        // Verify exact byte offsets!
        let p0 = &out.url_patches[0];
        assert_eq!(p0.target, 1);
        assert_eq!(p0.is_font, 1);
        assert_eq!(
            &out.font_faces_css[p0.byte_offset as usize..(p0.byte_offset + p0.byte_len) as usize],
            "/fonts/my.woff2"
        );
        let p1 = &out.url_patches[1];
        assert_eq!(p1.target, 0);
        assert_eq!(p1.is_font, 0);
        assert_eq!(
            &out.css[p1.byte_offset as usize..(p1.byte_offset + p1.byte_len) as usize],
            "/img/bg.png"
        );
    }

    #[test]
    fn test_whitespace_custom_prop_and_nesting() {
        let css = r#"
            :root { --lightningcss-light: ; }
            .btn { color: red; &.active { color: blue; } }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(out.css.contains("--lightningcss-light:  ;"));
        assert!(out.css.contains(".btn { color: red; &.active { color: blue; } }"));
    }

    #[test]
    fn test_media_env_evaluation() {
        let mut cfg = default_cfg();
        cfg.media_env = Some(MediaEnv {
            width: 800.0,
            height: 600.0,
            dpr: 2.0,
            is_dark: true,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 1,
            prefers_reduced_transparency: true,
            inverted_colors: true,
            color_gamut: 1,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        });
        let css = r#"
            @media (min-width: 600px) and (max-width: 1000px) { .a { color: green; } }
            @media (min-width: 1200px) { .b { color: red; } }
            @media (prefers-color-scheme: dark) { .c { color: white; } }
            @media (prefers-contrast: more) { .d { color: black; } }
            @media (prefers-reduced-transparency: reduce) { .e { opacity: 1; } }
            @media (inverted-colors: inverted) { .f { filter: invert(1); } }
            @media (color-gamut: p3) { .g { color: color(display-p3 1 0 0); } }
            @media (color-gamut: rec2020) { .h { color: red; } }
            @media (hover: hover) and (pointer: fine) { .i { cursor: pointer; } }
        "#;
        let out = scope_css_core(css, cfg);
        assert!(out.has_media_rules);
        assert!(out.css.contains(".a { color: green; }"));
        assert!(!out.css.contains(".b"));
        assert!(out.css.contains(".c { color: white; }"));
        assert!(out.css.contains(".d { color: black; }"));
        assert!(out.css.contains(".e { opacity: 1; }"));
        assert!(out.css.contains(".f { filter: invert(1); }"));
        assert!(out.css.contains(".g {"));
        assert!(!out.css.contains(".h"));
        assert!(out.css.contains(".i { cursor: pointer; }"));
    }

    #[test]
    fn test_font_family_var_and_shadow_host_context_and_eot_prune() {
        let css = r#"
            @font-face {
                font-family: "Inter";
                src: url("/fonts/inter.eot");
                src: url("/fonts/inter.eot?#iefix") format("embedded-opentype"), url("/fonts/inter.woff2") format("woff2"), url("/fonts/inter.ttf") format("truetype");
            }
            .x {
                --my-font: var(--base-font, "Inter", sans-serif), "Inter";
                font-family: var(--my-font), "Inter", sans-serif;
            }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(!out.font_faces_css.contains(".eot"));
        assert!(!out.font_faces_css.contains("embedded-opentype"));
        assert!(!out.font_faces_css.contains(".ttf"));
        assert!(out.font_faces_css.contains("/fonts/inter.woff2"));
        assert!(
            out.css
                .contains("--my-font: var(--base-font, \"Inter\", sans-serif), \"vdom-vp1-Inter\";")
        );
        assert!(
            out.css
                .contains("font-family: var(--my-font), \"vdom-vp1-Inter\", sans-serif;")
        );

        let mut sr_cfg = default_cfg();
        sr_cfg.shadow_root_mode = true;
        let sr_css = r#"
            :host-context(html[dark]) .item { color: white; }
            :host-context(:root.dark) .item2 { color: gray; }
            :host(:not(:defined)) { display: none; }
        "#;
        let sr_out = scope_css_core(sr_css, sr_cfg);
        assert!(sr_out.css.contains(":host-context(div:where(.vdom-html)[dark]) .item"));
        assert!(sr_out.css.contains(":host-context(.vdom-html.dark) .item2"));
        assert!(sr_out.css.contains(":host(:not(:defined):not([data-vdom-defined]))"));
    }

    #[test]
    fn test_specificity_color_scheme_media_and_edge_cases() {
        // 1. Specificity preservation for html/body/:root/*|html/*|body
        let spec_css = r#"
            html { color: red; }
            body { color: blue; }
            html.dark { color: white; }
            body#app { color: green; }
            html[dir="rtl"] { direction: rtl; }
            *|html { margin: 0; }
            *|body { padding: 0; }
            :root { --accent: pink; }
            :is(html, body) { box-sizing: border-box; }
        "#;
        let out = scope_css_core(spec_css, default_cfg());
        assert!(out.css.contains("div:where(.vdom-html) { color: red; }"));
        assert!(out.css.contains("div:where(.vdom-body) { color: blue; }"));
        assert!(out.css.contains("div:where(.vdom-html).dark { color: white; }"));
        assert!(out.css.contains("div:where(.vdom-body)#app { color: green; }"));
        assert!(out.css.contains("div:where(.vdom-html)[dir=\"rtl\"] { direction: rtl; }"));
        assert!(out.css.contains("div:where(.vdom-html) { margin: 0; }"));
        assert!(out.css.contains("div:where(.vdom-body) { padding: 0; }"));
        assert!(out.css.contains(".vdom-html { --accent: pink; }"));
        assert!(out.css.contains(":is(div:where(.vdom-html), div:where(.vdom-body))"));

        // 2. color-scheme: light dark / dark light / only light dark and light-dark()
        let mut dark_cfg = default_cfg();
        dark_cfg.media_env = Some(MediaEnv {
            width: 800.0,
            height: 600.0,
            dpr: 1.0,
            is_dark: true,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 0,
            prefers_reduced_transparency: false,
            inverted_colors: false,
            color_gamut: 1,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        });
        let cs_out = scope_css_core(
            ":root { color-scheme: light dark; } .b { color-scheme: only dark light; } .c { color-scheme: var(--cs, light dark); } .d { color-scheme: var(--a, var(--b, only light dark)); }",
            dark_cfg,
        );
        assert!(cs_out.has_media_rules);
        assert!(cs_out.css.contains("color-scheme: dark;"));
        assert!(cs_out.css.contains("color-scheme: only dark;"));
        assert!(cs_out.css.contains("color-scheme: var(--cs, dark);"));
        assert!(cs_out.css.contains("color-scheme: var(--a, var(--b, only dark));"));

        let cs_no_env = scope_css_core(".c { color-scheme: var(--cs, light dark); }", default_cfg());
        assert!(cs_no_env.has_media_rules);
        assert!(cs_no_env.css.contains("color-scheme: var(--cs, light dark);"));

        let scope_direct = scope_css_core(
            "@scope (.card) { color: red; p { color: blue; } }",
            default_cfg(),
        );
        assert!(
            scope_direct
                .css
                .contains("@scope (.card) { color: red; p { color: blue; } }"),
            "got: {}",
            scope_direct.css
        );

        let ld_out = scope_css_core(".x { color: light-dark(black, white); }", default_cfg());
        assert!(ld_out.has_media_rules);

        // 3. media.rs fixes: boolean prefers-color-scheme, 3-valued not (unknown), whitespace, calc()
        let env = MediaEnv {
            width: 800.0,
            height: 600.0,
            dpr: 1.0,
            is_dark: false,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 0,
            prefers_reduced_transparency: false,
            inverted_colors: false,
            color_gamut: 1,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        };
        assert!(media::evaluate_media_query("(prefers-color-scheme)", &env));
        assert!(!media::evaluate_media_query("not (unknown-feature: foo)", &env));
        assert!(media::evaluate_media_query("only\t\nscreen and (min-width: calc(768px + 1px))", &env));
        assert!(!media::evaluate_media_query("not\t\nscreen", &env));
        assert!(!media::evaluate_media_query("(min-width: calc(800px + 1px))", &env));
        assert!(media::evaluate_media_query("(color-gamut: p3)", &env));

        // 4. @container style(--prop), @keyframes custom props, non-ASCII var(), @starting-style, @scope, nested @media --vdom-rem
        let mut ns_cfg = default_cfg();
        ns_cfg.namespace_custom_props = true;
        let edge_css = r#"
            @container style(--theme: dark) { .card { color: var(--fg-日本語); } }
            @keyframes pulse { from { --progress: 0; opacity: var(--a); } to { --progress: 1; } }
            @starting-style { .popover { opacity: 0; } }
            @scope (html.dark) to (body > .footer) { .item { color: white; } }
            html { font-size: 10px; @media (min-width: 700px) { font-size: 12px; } }
        "#;
        let edge_out = scope_css_core(edge_css, ns_cfg);
        assert!(edge_out.css.contains("@container style(--vdom-vp1-theme: dark)"));
        assert!(edge_out.css.contains("var(--vdom-vp1-fg-日本語)"));
        assert!(edge_out.css.contains("--vdom-vp1-progress: 0;"));
        assert!(edge_out.css.contains("var(--vdom-vp1-a)"));
        assert!(edge_out.css.contains("@starting-style { .popover { opacity: 0; } }"));
        assert!(edge_out.css.contains("@scope (div:where(.vdom-html).dark) to (div:where(.vdom-body) > .footer)"));
        assert!(edge_out.css.contains("font-size: 12px; --vdom-rem: 12px;"));

        // 5. ABI round-trip with shadow_root_mode (128) and color_gamut = p3 (1)
        let mut req = Vec::new();
        let flags: u32 = 4 | 32 | 128; // scope_rem_units | has_media_env | shadow_root_mode
        write_u32(&mut req, flags);
        req.extend_from_slice(&800.0f64.to_le_bytes());
        req.extend_from_slice(&600.0f64.to_le_bytes());
        req.extend_from_slice(&2.0f64.to_le_bytes());
        req.push(1); // is_dark
        req.push(1 << 4); // prefers_contrast = more
        req.push(1); // color_gamut = p3
        write_str(&mut req, "vdom-abi");
        write_str(&mut req, "vdom-html");
        write_str(&mut req, "vdom-body");
        write_u32(&mut req, 0);
        write_u32(&mut req, 0);
        write_str(
            &mut req,
            ":host-context(html[dark]) { color: white; } @media (color-gamut: p3) and (prefers-contrast: more) { .p3 { opacity: 1; } }",
        );
        let decoded = decode_and_scope(&req).expect("ABI decode failed");
        assert!(decoded.css.contains(":host-context(div:where(.vdom-html)[dark])"));
        assert!(decoded.css.contains(".p3 { opacity: 1; }"));
    }

    #[test]
    fn root_font_size_math_expr_and_media_ch_unit() {
        // 1. --vdom-rem resolution inside CSS math expressions (crystal-lang.org clamp(90%, ...))
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("clamp(90%, min(1.4cqw, 2.3cqh), 120%)"),
            Some("clamp(14.4px, min(1.4cqw, 2.3cqh), 19.2px)".to_string())
        );
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("calc(1.2rem + 0.5cqw)"),
            Some("calc(19.2px + 0.5cqw)".to_string())
        );
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("clamp(0.875em, 1vw, 1.25rem)"),
            Some("clamp(14px, 1vw, 20px)".to_string())
        );
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("max(100%, 16px)"),
            Some("max(16px, 16px)".to_string())
        );
        let mut crystal_cfg = default_cfg();
        crystal_cfg.scope_viewport_units = true;
        let crystal_out = scope_css_core(
            "@layer defaults { :root { font-size: 1.4em; font-size: clamp(90%, min(1.4vw, 2.3vh), 120%); } }",
            crystal_cfg,
        );
        assert!(
            crystal_out
                .css
                .contains("--vdom-rem: clamp(14.4px, min(1.4cqw, 2.3cqh), 19.2px);"),
            "got: {}",
            crystal_out.css
        );

        // 2. `ch` unit in @media length evaluation (80ch == 640px at 8px/ch)
        let narrow_env = MediaEnv {
            width: 600.0,
            height: 800.0,
            dpr: 1.0,
            is_dark: false,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 0,
            prefers_reduced_transparency: false,
            inverted_colors: false,
            color_gamut: 1,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        };
        let wide_env = MediaEnv {
            width: 641.0,
            ..narrow_env
        };
        assert!(media::evaluate_media_query("(max-width: 80ch)", &narrow_env));
        assert!(!media::evaluate_media_query("(max-width: 80ch)", &wide_env));
        assert!(media::evaluate_media_query("(min-width: calc(70ch + 40px))", &narrow_env));
        assert!(!media::evaluate_media_query("(min-width: calc(80ch + 1px))", &narrow_env));
        assert!(media::evaluate_media_query("(min-width: calc(80ch + 1px))", &wide_env));
    }

    #[test]
    fn var_root_font_size_and_logical_viewport_units() {
        // IMDb regression: `:root { --ipt-font-root-size: 100%; font-size: var(--ipt-font-root-size); }`
        // must not emit `var(...)` into `--vdom-rem` (which resolves as 100% of container width/height).
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("var(--ipt-font-root-size)"),
            None
        );
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("calc(1 * var(--ipt-font-root-size))"),
            None
        );
        assert_eq!(
            rewrite::resolve_root_font_size_for_rem("100%"),
            Some("16px".to_string())
        );

        let mut cfg = default_cfg();
        cfg.scope_viewport_units = true;
        let out = scope_css_core(
            ":root { --ipt-font-root-size: 100%; font-size: var(--ipt-font-root-size); } .box { inline-size: 50vi; max-inline-size: 80dvi; block-size: 40vb; min-block-size: 20dvb; }",
            cfg,
        );
        assert!(!out.css.contains("--vdom-rem:"), "got: {}", out.css);
        assert!(out.css.contains("inline-size: 50cqi"), "got: {}", out.css);
        assert!(out.css.contains("max-inline-size: 80cqi"), "got: {}", out.css);
        assert!(out.css.contains("block-size: 40cqb"), "got: {}", out.css);
        assert!(out.css.contains("min-block-size: 20cqb"), "got: {}", out.css);
    }

    #[test]
    fn import_supports_and_double_escape_url_patches() {
        let mut cfg = default_cfg();
        cfg.record_url_patches = true;
        let css = r#"
            @import "https://example.com/a.css" supports(background: url(https://bad.example/ignore.png));
            @import url("https://example.com/b.css") screen;
            .double { background: url("\\6a avascript:alert(1)"); }
            .safe { background: url("data:font/x-custom-very-long-font-subtype-name-12345;base64,AAAA"); }
            .badfont { background: url("data:font/abc\u{00e9};base64,AAAA"); }
            .badfont2 { background: url("data:font/x-custom-very-long-font-subtype-name-12345!bad"); }
        "#;
        let out = scope_css_core(css, cfg);
        assert_eq!(
            out.imports,
            vec!["https://example.com/a.css", "https://example.com/b.css"]
        );
        assert!(!out.css.contains("6a avascript"), "got: {}", out.css);
        assert!(out.css.contains(".double { background: url(\"data:,\"); }"), "got: {}", out.css);
        assert!(out.css.contains("data:font/x-custom-very-long-font-subtype-name-12345;base64,AAAA"));
        assert!(out.css.contains(".badfont2 { background: url(\"data:,\"); }"));
        assert!(scanner::is_unsafe_css_url("data:font/abc\u{00e9};base64,AAAA"));
        assert!(scanner::is_unsafe_css_url("data:font/x-custom-very-long-font-subtype-name-12345"));
        // Regression checks for #76: valid UTF-8 SVG data URIs and >40B font URIs with non-ASCII after `;`
        assert!(!scanner::is_unsafe_css_url(
            "data:image/svg+xml;utf8,<svg><text>caf\u{00e9}</text></svg>"
        ));
        assert!(!scanner::is_unsafe_css_url("data:image/svg+xml,\u{00e9}"));
        assert!(!scanner::is_unsafe_css_url(
            "data:font/x-custom-very-long-font-subtype-name-12345;base64,AAAA#\u{00e9}"
        ));
        assert!(scanner::is_unsafe_css_url(
            "data:font/x-custom-very-long-font-subtype-name-12345\u{00e9};base64,AAAA"
        ));
        assert!(scanner::is_unsafe_css_url("data:text/html,\u{00e9}"));
    }

    #[test]
    fn streaming_font_and_animation_rewrites_with_quoted_commas() {
        let mut fonts = HashMap::new();
        fonts.insert("inter".to_string(), "vdom-vp1-Inter".to_string());
        assert_eq!(
            rewrite::rewrite_font_family_value("\"a,b\", \"Inter\", sans-serif", &fonts),
            "\"a,b\", \"vdom-vp1-Inter\", sans-serif"
        );
        assert!(matches!(
            rewrite::rewrite_font_family_value("Arial, sans-serif", &fonts),
            std::borrow::Cow::Borrowed(_)
        ));
        assert!(matches!(
            rewrite::rewrite_font_shorthand_value("400 14px/1.5 Arial, sans-serif", &fonts),
            std::borrow::Cow::Borrowed(_)
        ));
        assert_eq!(
            rewrite::rewrite_font_shorthand_value("400 14px/1.5 \"Inter\", sans-serif", &fonts),
            "400 14px/1.5 \"vdom-vp1-Inter\", sans-serif"
        );
        let mut kf = HashMap::new();
        kf.insert("spin".to_string(), "vdom-vp1-spin".to_string());
        assert_eq!(
            rewrite::rewrite_animation_value("fade 1s ease, spin 2s linear infinite", &kf),
            "fade 1s ease, vdom-vp1-spin 2s linear infinite"
        );
        assert!(matches!(
            rewrite::rewrite_animation_value("none", &kf),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    #[test]
    fn root_font_shorthand_viewport_units_emit_vdom_rem() {
        let mut cfg = default_cfg();
        cfg.scope_viewport_units = true;
        cfg.scope_rem_units = true;
        let out = scope_css_core(
            "html { font: 400 2vw/1.5 sans-serif; } .box { padding: 1.5rem; }",
            cfg,
        );
        assert!(
            out.css.contains("font: 400 2cqw/1.5 sans-serif;"),
            "got: {}",
            out.css
        );
        assert!(out.css.contains("--vdom-rem: 2cqw;"), "got: {}", out.css);
        assert!(
            out.css.contains("calc(1.5 * var(--vdom-rem, 16px))"),
            "got: {}",
            out.css
        );
    }

    #[test]
    fn root_subject_excludes_negation_has_and_is_pseudo_classes() {
        let css = r#"
            :not(html) { font-size: 20px; }
            :not(:root) { font-size: 22px; }
            div:has(:root) { font-size: 24px; }
            :is(html, body) { font-size: 18px; }
            [data-cls=".vdom-html"] { font-size: 26px; }
            html:not(.style-scope) { font-size: 10px; }
            :root.dark { font-size: 12px; }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert!(
            !out.css.contains("--vdom-rem: 20px"),
            ":not(html) must not emit --vdom-rem: {}",
            out.css
        );
        assert!(
            !out.css.contains("--vdom-rem: 22px"),
            ":not(:root) must not emit --vdom-rem: {}",
            out.css
        );
        assert!(
            !out.css.contains("--vdom-rem: 24px"),
            "div:has(:root) must not emit --vdom-rem: {}",
            out.css
        );
        assert!(
            !out.css.contains("--vdom-rem: 18px"),
            ":is(html, body) must not emit --vdom-rem: {}",
            out.css
        );
        assert!(
            !out.css.contains("--vdom-rem: 26px"),
            "attr selector must not emit --vdom-rem: {}",
            out.css
        );
        assert!(
            out.css
                .contains("div:where(.vdom-html):not(.style-scope) { font-size: 10px; --vdom-rem: 10px; }"),
            "html:not(.style-scope) must still emit --vdom-rem: {}",
            out.css
        );
        assert!(
            out.css
                .contains(".vdom-html.dark { font-size: 12px; --vdom-rem: 12px; }"),
            ":root.dark must still emit --vdom-rem: {}",
            out.css
        );
    }

    #[test]
    fn import_layer_double_escape_and_nested_combinators() {
        let css = r#"
            @import url("https://example.com/base.css") layer(base) supports(display: grid) screen;
            @import url("\\6a avascript:alert(1)");
            @import "https://example.com/theme.css" layer(theme);
            .wrap {
                &:root { color: red; }
                & > html { color: blue; }
                & > body { color: green; }
                html& { color: yellow; }
            }
        "#;
        let out = scope_css_core(css, default_cfg());
        assert_eq!(
            out.imports,
            vec!["https://example.com/base.css", "https://example.com/theme.css"]
        );
        assert!(out.css.contains("&.vdom-html { color: red; }"), "got: {}", out.css);
        assert!(out.css.contains("& > :not(*) { color: blue; }"), "got: {}", out.css);
        assert!(out.css.contains("& > div:where(.vdom-body) { color: green; }"), "got: {}", out.css);
        assert!(out.css.contains("div:where(.vdom-html)& { color: yellow; }"), "got: {}", out.css);
    }

    #[test]
    fn deep_nesting_and_malformed_media_do_not_overflow_stack() {
        let mut deep_media = String::new();
        for _ in 0..200 {
            deep_media.push_str("@media all { ");
        }
        deep_media.push_str(".leaf { color: red; }");
        for _ in 0..200 {
            deep_media.push_str(" }");
        }
        let out = scope_css_core(&deep_media, default_cfg());
        assert!(out.css.contains(".leaf"));

        let mut deep_style = String::new();
        for _ in 0..200 {
            deep_style.push_str(".a { ");
        }
        deep_style.push_str("color: blue;");
        for _ in 0..200 {
            deep_style.push_str(" }");
        }
        let out2 = scope_css_core(&deep_style, default_cfg());
        assert!(out2.css.contains("color: blue;"));

        let env = MediaEnv {
            width: 800.0,
            height: 600.0,
            dpr: 1.0,
            is_dark: false,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 0,
            prefers_reduced_transparency: false,
            inverted_colors: false,
            color_gamut: 0,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        };
        let deep_calc = format!("(min-width: {}10px{})", "calc(".repeat(100), ")".repeat(100));
        assert!(!media::evaluate_media_query(&deep_calc, &env));
        let deep_cond = format!("{}screen{}", "(".repeat(100), ")".repeat(100));
        assert!(!media::evaluate_media_query(&deep_cond, &env));

        // Unterminated string/escape/comment at EOF must not panic.
        let _ = scope_css_core("/* open comment", default_cfg());
        let _ = scope_css_core(".x { content: \"unclosed\\", default_cfg());
        let _ = scope_css_core(".x { background: url(\"unclosed", default_cfg());

        // Deeply nested var() fallbacks in color-scheme must not overflow the stack.
        let deep_var = format!(
            ".cs {{ color-scheme: {}light dark{}; }}",
            "var(--a, ".repeat(200),
            ")".repeat(200)
        );
        let _ = scope_css_core(&deep_var, default_cfg());
    }

    #[test]
    fn adversarial_css_and_abi_fuzz_does_not_panic() {
        const TOKENS: &[&str] = &[
            ".a", "{", "}", "(", ")", "[", "]", ";", ":", ",", "\"", "'", "\\", "/*", "*/",
            "@media", "@scope", "@container", "@font-face", "style(", "url(", "image-set(",
            "var(", "calc(", ":host-context(", "color-scheme:", "light dark", "!important",
            "1rem", "1vw", "html", "body", ":root", "a.eot", "and", "or", "not", " ", "\n",
        ];
        let mut state: u32 = 0xcafe_babe;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let env = MediaEnv {
            width: 1280.0,
            height: 720.0,
            dpr: 2.0,
            is_dark: true,
            is_print: false,
            reduced_motion: false,
            forced_colors: false,
            prefers_contrast: 0,
            prefers_reduced_transparency: false,
            inverted_colors: false,
            color_gamut: 0,
            hover_none: false,
            any_hover_none: false,
            pointer: 0,
            any_pointer: 0,
        };
        let mut css = String::with_capacity(256);
        for _ in 0..1000 {
            css.clear();
            let count = (next() % 18) + 1;
            for _ in 0..count {
                let idx = (next() as usize) % TOKENS.len();
                css.push_str(TOKENS[idx]);
            }
            let mut cfg = default_cfg();
            cfg.media_env = Some(env);
            let _ = scope_css_core(&css, cfg);
            let _ = media::evaluate_media_query(&css, &env);
        }
        // Binary ABI fuzz including absurd counts/lengths to verify checked_add and capacity caps.
        let mut raw = Vec::with_capacity(128);
        for _ in 0..2000 {
            raw.clear();
            let len = (next() % 96) as usize;
            for _ in 0..len {
                raw.push(next() as u8);
            }
            let _ = decode_and_scope(&raw);
        }
        // Explicit u32::MAX string length and huge map counts must return None.
        let mut bad = Vec::new();
        bad.extend_from_slice(&0u32.to_le_bytes());
        bad.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(decode_and_scope(&bad).is_none());
    }

    #[test]
    fn nth_child_of_html_remaps_to_html_type_selector() {
        let out = scope_css_core("li:nth-child(2n+1 of html) { color: red; }", default_cfg());
        assert!(
            out.css.contains("of div:where(.vdom-html)"),
            "expected html after 'of' to remap to html type selector, got: {}",
            out.css
        );
        let desc = scope_css_core("div html { color: red; }", default_cfg());
        assert!(
            desc.css.contains("div :not(*)"),
            "descendant html after div must stay :not(*), got: {}",
            desc.css
        );
        let dot_of = scope_css_core(".of html { color: red; }", default_cfg());
        assert!(
            dot_of.css.contains(".of :not(*)"),
            "descendant html after .of class must stay :not(*), got: {}",
            dot_of.css
        );
        let root_of = scope_css_core("li:nth-child(2n+1 of :root) { color: red; }", default_cfg());
        assert!(
            root_of.css.contains("of .vdom-html"),
            "expected :root after 'of' to remap to html selector, got: {}",
            root_of.css
        );
        let desc_root = scope_css_core("div :root { color: red; }", default_cfg());
        assert!(
            desc_root.css.contains("div :not(*)"),
            "descendant :root after div must stay :not(*), got: {}",
            desc_root.css
        );
    }

    #[test]
    fn quoted_keyframes_with_whitespace_stay_quoted() {
        let out = scope_css_core(
            r#"@keyframes "fade in" { from { opacity: 0; } } .x { animation: "fade in" 1s; }"#,
            default_cfg(),
        );
        assert!(
            out.css.contains(r#"@keyframes "vdom-vp1-fade in""#),
            "expected quoted @keyframes name with space, got: {}",
            out.css
        );
        assert!(
            out.css.contains(r#"animation: "vdom-vp1-fade in" 1s;"#),
            "expected quoted animation name with space, got: {}",
            out.css
        );

        let punct = scope_css_core(
            r#"@keyframes "a,b" { from { opacity: 0; } } @keyframes "c(d)" { from { opacity: 1; } } .x { animation: "a,b" 1s, "c(d)" 2s; }"#,
            default_cfg(),
        );
        assert!(
            punct.css.contains(r#"@keyframes "vdom-vp1-a,b""#)
                && punct.css.contains(r#"@keyframes "vdom-vp1-c(d)""#)
                && punct.css.contains(r#"animation: "vdom-vp1-a,b" 1s, "vdom-vp1-c(d)" 2s;"#),
            "expected quoted @keyframes and animation names with punctuation, got: {}",
            punct.css
        );

        let esc_kf = scope_css_core(
            r#"@keyframes fade\ in { from { opacity: 0; } } .x { animation: fade\ in 1s; }"#,
            default_cfg(),
        );
        assert!(
            esc_kf.css.contains(r#"@keyframes vdom-vp1-fade\ in"#)
                && esc_kf.css.contains(r#"animation: vdom-vp1-fade\ in 1s;"#),
            "expected unquoted escaped @keyframes name and matching animation ref, got: {}",
            esc_kf.css
        );

        let mut ns_cfg = default_cfg();
        ns_cfg.namespace_custom_props = true;
        let esc_colon = scope_css_core(
            r#".x { --foo\:bar: red; color: var(--foo\:bar); }"#,
            ns_cfg,
        );
        assert!(
            esc_colon.css.contains(r#"--vdom-vp1-foo\:bar: red;"#)
                && esc_colon.css.contains(r#"color: var(--vdom-vp1-foo\:bar);"#),
            "expected escaped colon in custom property name to stay intact, got: {}",
            esc_colon.css
        );
    }

    #[test]
    fn utf8_multibyte_strings_comments_and_custom_props() {
        let mut cfg = default_cfg();
        cfg.namespace_custom_props = true;
        let out = scope_css_core(
            "\u{FEFF}/* 中文注释 */ .x { --日本語: \"🎉 /* keep */ 漢字\"; content: var(--日本語); }",
            cfg,
        );
        assert!(
            out.css.contains(r#"--vdom-vp1-日本語: "🎉 /* keep */ 漢字";"#)
                && out.css.contains("content: var(--vdom-vp1-日本語);")
                && !out.css.contains("中文注释"),
            "unexpected utf8 scoped CSS output: {}",
            out.css
        );
    }

    #[test]
    fn tailwind_escaped_arbitrary_selector_with_nesting() {
        let css = r#"@layer utilities { .w-\[calc\(100\%-1rem\)\] { width: calc(100% - 1rem); &:has(> :is(html, :where(body))) { @starting-style { opacity: 0; } } } }"#;
        let mut cfg = default_cfg();
        cfg.scope_rem_units = true;
        let out = scope_css_core(css, cfg);
        assert!(
            out.css.contains(".w-\\[calc\\(100\\%-1rem\\)\\]")
                && out.css.contains("div:where(.vdom-html)")
                && out.css.contains("div:where(.vdom-body)")
                && out.css.contains("@starting-style"),
            "unexpected Tailwind v4 arbitrary selector output: {}",
            out.css
        );
    }

    #[test]
    fn container_queries_anonymous_layer_and_malformed_eof_recovery() {
        let css = "@container sidebar (min-width: 300px) { :root { color: red; } } \
                   @layer { .anon { display: flex; } } \
                   .ok { background: url(\"unclosed-at-eof";
        let out = scope_css_core(css, default_cfg());
        assert!(
            out.css.contains("@container sidebar (min-width: 300px)")
                && out.css.contains(".vdom-html")
                && out.css.contains(".anon"),
            "unexpected container/layer/EOF output: {}",
            out.css
        );

        let stray = "} } .after { color: green; } @media { .m { padding: 0; } }";
        let stray_out = scope_css_core(stray, default_cfg());
        assert!(
            stray_out.css.contains(".after") && stray_out.css.contains("@media {"),
            "expected recovery after stray braces, got: {}",
            stray_out.css
        );
    }

    #[test]
    fn deterministic_nested_at_rules_and_escapes_fuzz() {
        let mut state: u32 = 0xc0ff_ee42;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let wrappers = [
            "@media (min-width: 600px)",
            "@container card (inline-size > 20rem)",
            "@supports selector(:has(> .a\\:b))",
            "@layer utilities",
        ];
        let decls = [
            "color: var(--日本語);",
            "background: url(\"img/my file.png#id\");",
            "width: calc(100% - 1rem);",
            "content: \"</style>🎉\";",
        ];
        for i in 0..200 {
            let w1 = wrappers[(next() as usize) % wrappers.len()];
            let w2 = wrappers[(next() as usize) % wrappers.len()];
            let d = decls[(next() as usize) % decls.len()];
            let full = format!("{w1} {{ {w2} {{ .item-{i}\\:x {{ {d} }} }} }}");
            let mut cfg = default_cfg();
            cfg.namespace_custom_props = (i & 1) == 0;
            cfg.scope_rem_units = (i & 2) == 0;
            let out = scope_css_core(&full, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            // Also verify truncation at a valid UTF-8 boundary never panics.
            let target = (next() as usize) % full.len().max(1);
            let cut = full
                .char_indices()
                .map(|(idx, _)| idx)
                .take_while(|&idx| idx <= target)
                .last()
                .unwrap_or(0);
            let _ = scope_css_core(&full[..cut], default_cfg());
        }
    }

    #[test]
    fn deterministic_200_keyframes_font_face_url_and_custom_props() {
        let mut state: u32 = 0xa5a5_5a5a;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let kf_names = ["\"fade in\"", "spin-fast", "\"slide up\""];
        let urls = [
            "url(\"fonts/my font.woff2\")",
            "url(\"img/a(1).png#frag\")",
            "url(\"data:image/svg+xml,%3Csvg%3E%3C/svg%3E\")",
            "url(plain/icon.png)",
        ];
        for i in 0..200 {
            let kf = kf_names[(next() as usize) % kf_names.len()];
            let u = urls[(next() as usize) % urls.len()];
            let hoist = (i & 1) == 0;
            let ns = (i & 2) == 0;
            let css = format!(
                "@font-face {{ font-family: \"Face{i}\"; src: {u} format(\"woff2\"); }} \
                 @keyframes {kf} {{ from {{ opacity: 0; }} to {{ opacity: 1; }} }} \
                 .box-{i} {{ --tok\\:{i}: {u}; animation: {kf} 1s ease; font-family: \"Face{i}\", sans-serif; background: var(--tok\\:{i}); }}"
            );
            let mut cfg = default_cfg();
            cfg.hoist_font_faces = hoist;
            cfg.namespace_custom_props = ns;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if hoist {
                assert!(
                    out.font_faces_css.contains("@font-face"),
                    "expected hoisted @font-face on iter {i}: {}",
                    out.font_faces_css
                );
            }
            if kf.starts_with('"') {
                assert!(
                    out.css.contains("@keyframes \"vdom-vp1-"),
                    "expected quoted scoped @keyframes on iter {i}: {}",
                    out.css
                );
            }
        }
    }

    #[test]
    fn deterministic_200_media_env_evaluation_fuzz() {
        let mut state: u32 = 0x1b87_3593;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let clauses = [
            "(min-width: 600px)",
            "(max-width: 1200px)",
            "(width >= 800px)",
            "(prefers-color-scheme: dark)",
            "(prefers-reduced-motion: reduce)",
            "(forced-colors: active)",
            "(hover: hover)",
            "(pointer: fine)",
            "print",
        ];
        for i in 0..200 {
            let c1 = clauses[(next() as usize) % clauses.len()];
            let c2 = clauses[(next() as usize) % clauses.len()];
            let op = if (i & 1) == 0 { "and" } else { "," };
            let css = format!("@media {c1} {op} {c2} {{ .q-{i} {{ display: block; }} }}");
            let mut cfg = default_cfg();
            cfg.media_env = Some(MediaEnv {
                width: (320 + (next() % 1600)) as f64,
                height: (480 + (next() % 900)) as f64,
                dpr: if (i & 2) == 0 { 1.0 } else { 2.0 },
                is_dark: (i & 4) != 0,
                is_print: (i % 7) == 0,
                reduced_motion: (i & 8) != 0,
                forced_colors: (i % 11) == 0,
                prefers_contrast: (i % 3) as u8,
                prefers_reduced_transparency: (i % 5) == 0,
                inverted_colors: (i % 13) == 0,
                color_gamut: (i % 3) as u8,
                hover_none: (i & 16) != 0,
                any_hover_none: (i & 16) != 0,
                pointer: (i % 3) as u8,
                any_pointer: (i % 3) as u8,
            });
            let out = scope_css_core(&css, cfg);
            assert!(out.has_media_rules, "expected has_media_rules on iter {i}");
        }
    }

    #[test]
    fn deterministic_200_scope_nested_at_rules_and_bad_decls() {
        let mut state: u32 = 0x2c1b_3c6d;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@scope (.card) to (.slot)",
            "@media (width >= 480px)",
            "@supports (display: grid)",
            "@container main (inline-size > 10rem)",
            "@layer components",
        ];
        let decls = [
            "color: ;",
            ": red;",
            "--c: var(--missing, #0f0);",
            "background: url(\"a(1).png#x\");",
            "margin: 1rem 2rem",
            "font-family: \"A, B\", sans-serif;",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let d1 = decls[(next() as usize) % decls.len()];
            let d2 = decls[(next() as usize) % decls.len()];
            let css = format!("{r1} {{ {r2} {{ .s-{i} {{ {d1} {d2} }} }} }}");
            let mut cfg = default_cfg();
            cfg.namespace_custom_props = (i & 1) == 0;
            cfg.scope_rem_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
        }
    }

    #[test]
    fn deterministic_200_grid_math_color_mix_nesting_fuzz() {
        let mut state: u32 = 0x3b8f_12a9;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let decls = [
            "grid-template-columns: repeat(auto-fit, minmax(clamp(12rem, 20vw, 24rem), 1fr));",
            "width: calc(min(100vw, 90rem) - max(1rem, 2vh));",
            "color: color-mix(in oklch, light-dark(#111, #eee) 70%, transparent);",
            "font-size: clamp(0.875rem, 1.5vw + 0.5rem, 2rem);",
            "gap: max(0.5rem, min(2vw, 1.5rem));",
        ];
        for i in 0..200 {
            let d1 = decls[(next() as usize) % decls.len()];
            let d2 = decls[(next() as usize) % decls.len()];
            let css = format!(".grid-{i} {{ display: grid; {d1} & > .cell {{ {d2} }} }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".grid-{i}")));
        }
    }

    #[test]
    fn deterministic_200_animation_transform_filter_mask_url_fuzz() {
        let mut state: u32 = 0x517c_c1b7;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let decls = [
            "animation: \"fade in\" 0.3s ease-in-out infinite alternate;",
            "transition: transform 200ms cubic-bezier(0.4, 0, 0.2, 1), opacity 150ms;",
            "transform: translate3d(1rem, -2vh, 0) rotate(45deg) scale(1.1);",
            "filter: url(#blur-fx) drop-shadow(0 2px 4px rgba(0, 0, 0, 0.3));",
            "clip-path: polygon(0 0, 100% 0, 100% 80%, 0 100%);",
            "mask-image: url(\"masks/fade mask(1).svg#m\");",
            "backdrop-filter: blur(8px) saturate(1.2);",
        ];
        for i in 0..200 {
            let d1 = decls[(next() as usize) % decls.len()];
            let d2 = decls[(next() as usize) % decls.len()];
            let css = format!(
                "@keyframes \"fade in\" {{ from {{ opacity: 0; }} to {{ opacity: 1; }} }} \
                 .fx-{i} {{ {d1} {d2} }}"
            );
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".fx-{i}")));
        }
    }

    #[test]
    fn deterministic_200_property_palette_counter_page_starting_style_fuzz() {
        let mut state: u32 = 0x6c8e_9cf5;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@property --accent-c { syntax: '<color>'; inherits: false; initial-value: #3366ff; }",
            "@font-palette-values --brand { font-family: 'Palette Sans'; base-palette: 1; override-colors: 0 #111, 1 #eee; }",
            "@counter-style thumbs { system: cyclic; symbols: '+' '-'; suffix: ' '; }",
            "@page :first { margin: 2rem 1.5rem; @top-center { content: 'Header'; } }",
            "@starting-style { .item { opacity: 0; transform: translateY(1rem); } }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .at-{i} {{ list-style: thumbs; color: var(--accent-c); }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".at-{i}")));
        }
    }

    #[test]
    fn deterministic_200_import_layer_media_supports_scope_escape_fuzz() {
        let mut state: u32 = 0xbb67_ae85;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@import url(\"a\\\"b\\\\c.css\") layer(base.ui) supports(display: grid) (min-width: 40rem);",
            "@layer reset, theme, utilities; @layer theme { .t\\:a { content: \"</style>\"; } }",
            "@media screen and (prefers-color-scheme: dark) and (min-width: 600px) { .m\\#1 { padding: 1rem; } }",
            "@supports (selector(:has(> .x))) and (not (color: oklch(0.5 0.1 20))) { .s\\[0\\] { display: flex; } }",
            "@scope (.card\\:root) to (.slot\\'end) { :scope > .body { background: url(\"x\\)y.png\"); } }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .esc-{i} {{ color: inherit; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".esc-{i}")));
        }
    }

    #[test]
    fn deterministic_200_calc_var_url_unicode_range_escape_fuzz() {
        let mut state: u32 = 0x3c6e_f372;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let parts = [
            "width: calc(var(--a, calc(100% - 2rem)) + 1.5vw);",
            "color: var(--c\\:1, var(--c\\:2, #09f));",
            "background: url(\"img/a(b) c.png?v=1#top\");",
            "background-image: url(data:image/svg+xml;utf8,<svg/>);",
            "@font-face { font-family: \"U\\+1\"; src: url(\"f.woff2\") format(\"woff2\"); unicode-range: U+0000-00FF, U+0131, U+20??; }",
            "content: \"\\3c /style\\3e\";",
        ];
        for i in 0..200 {
            let p1 = parts[(next() as usize) % parts.len()];
            let p2 = parts[(next() as usize) % parts.len()];
            let css = format!(".cv-{i} {{ {p1} {p2} }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".cv-{i}")));
        }
    }

    #[test]
    fn deterministic_200_media_range_container_supports_prefers_fuzz() {
        let mut state: u32 = 0x2a3b_4c5d;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (30rem <= width <= 80rem) and (aspect-ratio >= 16/9) { .mr { display: grid; } }",
            "@media (prefers-reduced-motion: reduce) and (prefers-contrast: more) { .pm { animation: none; } }",
            "@container card (inline-size > 400px) and style(--theme: dark) { .ct { color: #fff; } }",
            "@supports (container-type: inline-size) and (not (display: masonry)) { .sp { container-type: inline-size; } }",
            "@layer a.b { @scope (.root) to (.hole) { :scope > .leaf { gap: 1rem; } } }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .rg-{i} {{ margin: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".rg-{i}")));
        }
    }

    #[test]
    fn deterministic_200_keyframes_font_face_nesting_pseudo_element_fuzz() {
        let mut state: u32 = 0x3b4c_5d6e;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@keyframes pulse-kf { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }",
            "@font-face { font-family: \"Inter Var\"; src: url(\"inter.woff2\") format(\"woff2\"); font-display: swap; }",
            ".card { &::before { content: \"\\00a0\"; } &::after { content: \"\"; } &:has(> .active) { border-color: #09f; } }",
            ".list > :is(li, dd)::marker { color: var(--mk, #666); }",
            "::view-transition-old(root), ::view-transition-new(root) { animation-duration: 0.25s; }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .ps-{i} {{ display: block; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".ps-{i}")));
        }
    }

    #[test]
    fn deterministic_200_property_layer_scope_container_color_mix_fuzz() {
        let mut state: u32 = 0x5be0_cd19;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@property --p { syntax: '<length>'; inherits: false; initial-value: 1rem; }",
            "@layer a { @scope (.r\\:1) to (.end) { :scope > .c { padding: calc(1rem + 2vw); } } }",
            "@container box (min-width: 20rem) { .in { width: calc(50cqw + 1rem); } }",
            ".cm { color: color-mix(in srgb, light-dark(#000, #fff) 60%, #09f); }",
            ".esc\\:x\\[0\\] { content: \"</style>\"; }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .mx-{i} {{ margin: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".mx-{i}")));
        }
    }

    #[test]
    fn deterministic_200_keyframes_font_face_part_slotted_calc_env_fuzz() {
        let mut state: u32 = 0x9b05_688c;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@keyframes slide { from { transform: translateX(0); } 50% { opacity: 0.5; } to { transform: translateX(1rem); } }",
            "@font-face { font-family: 'Sym'; src: url('sym.woff2') format('woff2'); unicode-range: U+0020-007F; }",
            "@supports selector(:has(> .item)) { .p\\:0::part(label) { color: inherit; } }",
            "::slotted(.tag) { padding: env(safe-area-inset-top, 0px); }",
            ".cl\\:1 { width: clamp(10rem, calc(50vw + 1rem), 40rem); }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .kf-{i} {{ display: block; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".kf-{i}")));
        }
    }

    #[test]
    fn deterministic_200_import_layer_supports_nesting_data_url_math_fuzz() {
        let mut state: u32 = 0x243f_6a88;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@import url(\"data:text/css;utf8,.x{color:red}\") layer(u) supports(display: grid);",
            "@media (min-width: 30rem) { @container (inline-size > 20rem) { .n { & > .c { gap: min(1rem, 2cqw); } } } }",
            ".v { color: var(--a, var(--b, var(--c, #123))); }",
            ".u { background: url(\"data:image/svg+xml;utf8,<svg></svg>\"); }",
            ".m { width: clamp(1rem, max(2vw, 3cqw), calc(10rem + 1vw)); }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .st-{i} {{ margin: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".st-{i}")));
        }
    }

    #[test]
    fn deterministic_200_kitchen_sink_at_rules_nesting_escape_math_fuzz() {
        let mut state: u32 = 0x7061_7468;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@keyframes k { from { opacity: 0; } to { opacity: 1; } }",
            "@font-face { font-family: 'F'; src: url('f.woff2') format('woff2'); }",
            "@container (width > 10rem) { .c\\:1 { width: calc(50cqw + 1rem); } }",
            "@supports (display: grid) { @layer l { @scope (.a) to (.b) { :scope > .x { color: var(--v, #000); } } } }",
            ".n { &:hover { font-size: clamp(1rem, 2vw, 3rem); } }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .ks-{i} {{ padding: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".ks-{i}")));
        }
    }

    #[test]
    fn deterministic_200_wave201_at_rules_nesting_escape_math_fuzz() {
        let mut state: u32 = 0x2010_0201;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@keyframes w2 { 0% { transform: translateX(0); } 100% { transform: translateX(2rem); } }",
            "@font-face { font-family: 'W'; src: url('w.woff2') format('woff2'); unicode-range: U+0000-00FF; }",
            "@container card (inline-size >= 15rem) { .b\\:2 { padding: calc(1rem + 2cqw); } }",
            "@supports (selector(:is(.a, .b))) { @layer u { @scope (.s) to (.t) { :scope > .i { color: var(--fg, #111); } } } }",
            ".g { &:focus-visible { line-height: clamp(1rem, 1.5vw + 0.5rem, 2rem); } }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .w201-{i} {{ border: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(out.css.contains(&format!(".w201-{i}")));
        }
    }

    #[test]
    fn deterministic_200_wave207_attr_pseudo_parens_malformed_fuzz() {
        let mut state: u32 = 0x2070_0207;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "a[data-x^=\"foo\\\"bar\" i]:not(:is(.a, .b)) { color: red; }",
            "@container (width > 12rem) { @supports (display: grid) { .e\\:1 { display: grid; } } }",
            "@layer x { @scope (.r) to (.l) { :scope > [aria-label*='hi'] { padding: 1rem; } } }",
            "@keyframes k7 { from { opacity: 0; } to { opacity: 1; } } @font-face { font-family: 'K'; src: url('k.woff2'); }",
            ":nth-child(2n+1 of .a, .b { margin: 0; }",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = format!("{r1} {r2} .w207-{i} {{ outline: 0; }}");
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            assert!(!out.css.is_empty());
        }
    }

    #[test]
    fn deterministic_200_wave213_escaped_atrules_media_var_eof_fuzz() {
        let mut state: u32 = 0x2130_0213;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "a[data-k=\"a\\\"b</style>\" s]:has(> .c\\:d) { --g: calc(var(--h, 1rem) + 2px); gap: var(--g); }",
            "@media (10rem <= width <= 80rem) { .m { padding-top: env(safe-area-inset-top, 12px); } }",
            "@container card (inline-size > 14rem) { @supports (selector(:has(*))) { @layer l { @scope (.a) to (.b) { :scope > .x { color: #123; } } } } }",
            "@keyframes w13 { 0% { opacity: 0; } 100% { opacity: 1; } } @font-face { font-family: 'W13'; src: url('f.woff2'); }",
            ".eof[data-q=\"unterminated { color: red",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 7 == 0 {
                format!("{r1} .w213-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w213-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave219_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2190_0219;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".p\\:9[data-s*=\"</style>\"] { &:hover > .c { color: var(--fg, #222); } }",
            "@media (20em <= width < 90em) { .r { padding: env(safe-area-inset-left, 8px); } }",
            "@container (width >= 10rem) { @supports (display: flex) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 4px) + 1rem); } } } } }",
            "@keyframes w19 { from { transform: scale(1); } to { transform: scale(1.1); } } @font-face { font-family: 'W19'; src: url('w19.woff2') format('woff2'); }",
            ".eof[data-u=\"open { display: block",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w219-{i} {{ padding: calc(var(--p, 0px) + 2rem);")
            } else {
                format!("{r1} {r2} .w219-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave225_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2250_0225;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".k\\:5[data-t^=\"</style>\"] { &:focus-within > .n { color: var(--c, #333); } }",
            "@media (15em <= width <= 75em) { .m5 { padding: env(safe-area-inset-right, 6px); } }",
            "@container box (inline-size >= 12rem) { @supports (display: grid) { @layer l { @scope (.x) { :scope .y { gap: calc(var(--s, 2px) + 1rem); } } } } }",
            "@keyframes w25 { 0% { opacity: 0.2; } 100% { opacity: 1; } } @font-face { font-family: 'W25'; src: url('w25.woff2') format('woff2'); }",
            ".eof[data-v=\"unclosed { color: blue",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w225-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w225-{i} {{ outline: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave231_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2310_0231;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".q\\:1[data-a*=\"</style>\"] { &:active > .z { color: var(--fg, #444); } }",
            "@media (12em <= width < 64em) { .m31 { padding: env(safe-area-inset-bottom, 10px); } }",
            "@container panel (inline-size > 16rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 3px) + 1rem); } } } } }",
            "@keyframes w31 { 0% { opacity: 0.1; } 100% { opacity: 1; } } @font-face { font-family: 'W31'; src: url('w31.woff2') format('woff2'); }",
            ".eof[data-e=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w231-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w231-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave237_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2370_0237;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".r\\:7[data-b*=\"</style>\"] { &:focus > .q { color: var(--bg, #555); } }",
            "@media (14em <= width <= 84em) { .m37 { padding: env(safe-area-inset-top, 4px); } }",
            "@container card (inline-size > 18rem) { @supports (display: flex) { @layer l { @scope (.a) { :scope .b { gap: calc(var(--g, 5px) + 1rem); } } } } }",
            "@keyframes w37 { 0% { opacity: 0.3; } 100% { opacity: 1; } } @font-face { font-family: 'W37'; src: url('w37.woff2') format('woff2'); }",
            ".eof[data-f=\"open { display: flex",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w237-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w237-{i} {{ outline: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave243_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2430_0243;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".s\\:3[data-c*=\"</style>\"] { &:hover > .w { color: var(--fg, #666); } }",
            "@media (16em <= width < 72em) { .m43 { padding: env(safe-area-inset-left, 12px); } }",
            "@container card (inline-size >= 20rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 6px) + 1rem); } } } } }",
            "@keyframes w43 { 0% { opacity: 0.4; } 100% { opacity: 1; } } @font-face { font-family: 'W43'; src: url('w43.woff2') format('woff2'); }",
            ".eof[data-g=\"open { display: block",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w243-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w243-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave249_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2490_0249;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".t\\:9[data-d*=\"</style>\"] { &:hover > .m { color: var(--fg, #777); } }",
            "@media (18em <= width < 96em) { .m49 { padding: env(safe-area-inset-right, 8px); } }",
            "@container card (inline-size >= 22rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 7px) + 1rem); } } } } }",
            "@keyframes w49 { 0% { opacity: 0.5; } 100% { opacity: 1; } } @font-face { font-family: 'W49'; src: url('w49.woff2') format('woff2'); }",
            ".eof[data-h=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w249-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w249-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave255_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2550_0255;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".u\\:5[data-e*=\"</style>\"] { &:hover > .n { color: var(--fg, #888); } }",
            "@media (20em <= width < 100em) { .m55 { padding: env(safe-area-inset-bottom, 6px); } }",
            "@container card (inline-size >= 24rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 8px) + 1rem); } } } } }",
            "@keyframes w55 { 0% { opacity: 0.6; } 100% { opacity: 1; } } @font-face { font-family: 'W55'; src: url('w55.woff2') format('woff2'); }",
            ".eof[data-i=\"open { display: flex",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w255-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w255-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave261_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2610_0261;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".v\\:1[data-f*=\"</style>\"] { &:hover > .p { color: var(--fg, #999); } }",
            "@media (22em <= width < 104em) { .m61 { padding: env(safe-area-inset-top, 14px); } }",
            "@container card (inline-size >= 26rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 9px) + 1rem); } } } } }",
            "@keyframes w61 { 0% { opacity: 0.7; } 100% { opacity: 1; } } @font-face { font-family: 'W61'; src: url('w61.woff2') format('woff2'); }",
            ".eof[data-j=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w261-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w261-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave267_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2670_0267;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".w\\:7[data-g*=\"</style>\"] { &:hover > .r { color: var(--fg, #aaa); } }",
            "@media (24em <= width < 108em) { .m67 { padding: env(safe-area-inset-left, 16px); } }",
            "@container card (inline-size >= 28rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 10px) + 1rem); } } } } }",
            "@keyframes w67 { 0% { opacity: 0.8; } 100% { opacity: 1; } } @font-face { font-family: 'W67'; src: url('w67.woff2') format('woff2'); }",
            ".eof[data-k=\"open { display: flex",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w267-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w267-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave273_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2730_0273;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:3[data-h*=\"</style>\"] { &:hover > .s { color: var(--fg, #bbb); } }",
            "@media (26em <= width < 112em) { .m73 { padding: env(safe-area-inset-right, 18px); } }",
            "@container card (inline-size >= 30rem) { @supports (display: grid) { @layer u { @scope (.a) { :scope .b { gap: calc(var(--g, 11px) + 1rem); } } } } }",
            "@keyframes w73 { 0% { opacity: 0.9; } 100% { opacity: 1; } } @font-face { font-family: 'W73'; src: url('w73.woff2') format('woff2'); }",
            ".eof[data-l=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w273-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w273-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave279_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2790_0279;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:4[data-i*=\"</style>\"] { &:focus > .t { color: var(--fg, #ccc); } }",
            "@media (28em <= width < 118em) { .m79 { padding: env(safe-area-inset-left, 20px); } }",
            "@container panel (inline-size >= 34rem) { @supports (display: flex) { @layer v { @scope (.c) { :scope .d { gap: calc(var(--g, 13px) + 1rem); } } } } }",
            "@keyframes w79 { 0% { opacity: 0.7; } 100% { opacity: 1; } } @font-face { font-family: 'W79'; src: url('w79.woff2') format('woff2'); }",
            ".eof[data-m=\"open { display: block",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w279-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w279-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave285_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2850_0285;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:5[data-j*=\"</style>\"] { &:active > .u { color: var(--fg, #ddd); } }",
            "@media (30em <= width < 120em) { .m85 { padding: env(safe-area-inset-top, 22px); } }",
            "@container card (inline-size >= 36rem) { @supports (display: grid) { @layer w { @scope (.e) { :scope .f { gap: calc(var(--g, 15px) + 1rem); } } } } }",
            "@keyframes w85 { 0% { opacity: 0.6; } 100% { opacity: 1; } } @font-face { font-family: 'W85'; src: url('w85.woff2') format('woff2'); }",
            ".eof[data-n=\"open { display: inline",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w285-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w285-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave291_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2910_0291;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:6[data-k*=\"</style>\"] { &:hover > .v { color: var(--fg, #eee); } }",
            "@media (32em <= width < 124em) { .m91 { padding: env(safe-area-inset-bottom, 24px); } }",
            "@container nav (inline-size >= 38rem) { @supports (display: grid) { @layer x { @scope (.g) { :scope .h { gap: calc(var(--g, 17px) + 1rem); } } } } }",
            "@keyframes w91 { 0% { opacity: 0.5; } 100% { opacity: 1; } } @font-face { font-family: 'W91'; src: url('w91.woff2') format('woff2'); }",
            ".eof[data-o=\"open { display: table",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w291-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w291-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave297_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x2970_0297;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:7[data-l*=\"</style>\"] { &:focus > .w { color: var(--fg, #111); } }",
            "@media (34em <= width < 128em) { .m97 { padding: env(safe-area-inset-left, 26px); } }",
            "@container hero (inline-size >= 40rem) { @supports (display: flex) { @layer y { @scope (.h) { :scope .i { gap: calc(var(--g, 19px) + 1rem); } } } } }",
            "@keyframes w97 { 0% { opacity: 0.4; } 100% { opacity: 1; } } @font-face { font-family: 'W97'; src: url('w97.woff2') format('woff2'); }",
            ".eof[data-p=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w297-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w297-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave303_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x3030_0303;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:8[data-m*=\"</style>\"] { &:hover > .y { color: var(--fg, #222); } }",
            "@media (36em <= width < 132em) { .m103 { padding: env(safe-area-inset-right, 28px); } }",
            "@container body (inline-size >= 42rem) { @supports (display: grid) { @layer z { @scope (.j) { :scope .k { gap: calc(var(--g, 21px) + 1rem); } } } } }",
            "@keyframes w103 { 0% { opacity: 0.3; } 100% { opacity: 1; } } @font-face { font-family: 'W103'; src: url('w103.woff2') format('woff2'); }",
            ".eof[data-q=\"open { display: flex",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w303-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w303-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave309_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x3090_0309;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:9[data-n*=\"</style>\"] { &:focus > .z { color: var(--fg, #333); } }",
            "@media (38em <= width < 136em) { .m109 { padding: env(safe-area-inset-top, 30px); } }",
            "@container card (inline-size >= 44rem) { @supports (display: flex) { @layer a { @scope (.k) { :scope .l { gap: calc(var(--g, 23px) + 1rem); } } } } }",
            "@keyframes w109 { 0% { opacity: 0.2; } 100% { opacity: 1; } } @font-face { font-family: 'W109'; src: url('w109.woff2') format('woff2'); }",
            ".eof[data-r=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w309-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w309-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave315_nested_atrules_media_escaped_var_eof_fuzz() {
        let mut state: u32 = 0x3150_0315;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".x\\:10[data-o*=\"</style>\"] { &:hover > .a { color: var(--fg, #444); } }",
            "@media (40em <= width < 140em) { .m115 { padding: env(safe-area-inset-bottom, 32px); } }",
            "@container hero (inline-size >= 46rem) { @supports (display: grid) { @layer b { @scope (.m) { :scope .n { gap: calc(var(--g, 25px) + 1rem); } } } } }",
            "@keyframes w115 { 0% { opacity: 0.1; } 100% { opacity: 1; } } @font-face { font-family: 'W115'; src: url('w115.woff2') format('woff2'); }",
            ".eof[data-s=\"open { display: flex",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w315-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w315-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave321_nested_atrules_has_is_where_attr_malformed_fuzz() {
        let mut state: u32 = 0x3210_0321;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".h\\:1[data-a~=\"</style>\"] :has(> .b) :is(.c, .d) :where(.e) { color: var(--c, #555); }",
            "@media (42em <= width < 144em) { @supports selector(:has(*)) { .m121 { margin: 0; } } }",
            "@container box (inline-size >= 48rem) { @layer c { @scope (.p) { :scope .q { gap: calc(var(--g, 27px) + 1rem); } } } }",
            "/* unclosed comment .x { color: red }",
            ".eof[data-t=\"open { display: grid",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w321-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w321-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave327_css_funcs_keyframes_fontface_escape_malformed_fuzz() {
        let mut state: u32 = 0x3270_0327;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ".fn\\:1[data-u*=\"</style>\"] { width: clamp(1rem, min(50vw, calc(20px + 2rem)), max(100px, 10rem)); color: color-mix(in srgb, red 40%, blue); }",
            "@keyframes k127 { from { background: url('a.png'); } to { background: url(\"b.png\"); } }",
            "@font-face { font-family: 'F127'; src: url('f127.woff2') format('woff2'); unicode-range: U+0000-00FF; }",
            ".bad\\:2 { padding: calc(var(--x, clamp(0px, 1vw, 9px)) + 1rem); }",
            ".eof[data-v=\"open { color: blue",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w327-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w327-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave333_nested_atrules_has_is_where_attr_eof_fuzz() {
        let mut state: u32 = 0x3330_0333;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (min-width: 600px) { @supports (display: grid) { .a\\:1:has(> .b[data-k*=\"</style>\" i]) { display: grid; } } }",
            "@container card (inline-size > 20rem) { @layer theme { :is(.c, .d\\:2):where([href^=\"https://\"]) { color: red; } } }",
            "@scope (.root) to (.stop) { :scope > .item[data-x~=\"val\"] { background: url('img.png'); } }",
            ".attr\\:3[title=\"a\\22 b\"][data-u=\"</STYLE\"] { margin: calc(1rem + 2vw); }",
            "/* unclosed comment </style> .hidden { color: red; }",
            ".eof[data-open=\"x { color: green",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w333-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w333-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave339_funcs_keyframes_fontface_escapes_pseudo_eof_fuzz() {
        let mut state: u32 = 0x3390_0339;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            ":is(.a\\:1, .b\\:2):where(.c):has(> .d) { width: clamp(1rem, min(40vw, calc(16px + 2rem)), max(120px, 8rem)); color: color-mix(in oklch, red 30%, blue); }",
            "@keyframes k339 { 0% { transform: translateX(calc(var(--dx, 0px) + 1rem)); background: url('a.png'); } 100% { background: url(\"b.png\"); } }",
            "@font-face { font-family: 'F339'; src: url('f339.woff2') format('woff2'); unicode-range: U+0020-007E, U+0100-017F; }",
            ".esc\\:3[data-s*=\"</style>\" i] { filter: drop-shadow(0 2px 4px color-mix(in srgb, black 20%, transparent)); }",
            ".eof[data-k=\"unterminated { padding: calc(1rem +",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w339-{i} {{ margin: clamp(0px, 2vw, 1rem);")
            } else {
                format!("{r1} {r2} .w339-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave345_nested_atrules_has_is_where_attr_eof_fuzz() {
        let mut state: u32 = 0x3450_0345;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports selector(:has(*)) { .m\\:1:has(> .n[data-z*=\"</style>\" i]) { transition: none; } } }",
            "@container nav (min-width: 30rem) { @layer base { :is(.p, .q\\:2):where([data-href^=\"https://\"]) { display: flex; } } }",
            "@scope (.card) to (.footer) { :scope > .body[data-t~=\"ok\"] { background: url('bg.png'); } }",
            ".a\\:3[title=\"x\\22 y\"][data-u=\"</STYLE\"] { padding: calc(1rem + 1vw); }",
            "/* unclosed comment </style> .skip { color: red; }",
            ".eof[data-open=\"v { color: blue",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w345-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w345-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave351_nested_atrules_has_is_where_attr_eof_fuzz() {
        let mut state: u32 = 0x3510_0351;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (container-type: inline-size) { .g\\:1:has(> .h[data-p*=\"</style>\" i]) { opacity: 1; } } }",
            "@container hero (max-width: 60rem) { @layer layout { :is(.j, .k\\:2):where([data-src^=\"https://\"]) { gap: 1rem; } } }",
            "@scope (.panel) to (.aside) { :scope > .row[data-r~=\"mid\"] { background: url('row.png'); } }",
            ".e\\:3[aria-label=\"a\\22 b\"][data-u=\"</STYLE\"] { margin: calc(2rem - 1vw); }",
            "/* unclosed comment </style> .dead { color: red; }",
            ".eof[data-open=\"z { color: purple",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w351-{i} {{ padding: calc(var(--q, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w351-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave357_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3570_0357;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media screen and (min-width: 40rem) { @supports (display: flex) { .u\\:1[data-x=\"\u{00e9}\u{2603}\"] { width: calc(var(--w, calc(10px + 2rem)) * 2); background: url(\"a\\27 b.png\"); } } }",
            "@container box (inline-size >= 12rem) { @layer comp { :has(> .v\\:2):is(.m, .n) { color: var(--fg, red); } } }",
            "@font-face { font-family: 'U357'; src: url('u357.woff2') format('woff2'); unicode-range: U+0000-00FF, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(1vw + 1rem)); }",
            "/* unclosed </style> .ignored { display: none; }",
            ".eof[data-v=\"open { background: url('trunc",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w357-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w357-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave363_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3630_0363;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (orientation: landscape) { @supports (gap: 1rem) { .p\\:1[data-u=\"\u{00f1}\u{2605}\"] { height: calc(var(--h, calc(8px + 1rem)) * 2); background: url(\"x\\27 y.png\"); } } }",
            "@container card (min-width: 18rem) { @layer ui { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--ink, black); } } }",
            "@font-face { font-family: 'U363'; src: url('u363.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".mal\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { visibility: hidden; }",
            ".eof[data-q=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w363-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w363-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave369_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3690_0369;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (display: grid) { .r\\:1[data-c=\"\u{00ea}\u{2602}\"] { width: calc(var(--w, calc(12px + 1rem)) * 2); background: url(\"b\\27 c.png\"); } } }",
            "@container panel (inline-size > 16rem) { @layer theme { :is(.x, .y\\:2):where(.z):has(> .q) { color: var(--fg, navy); } } }",
            "@font-face { font-family: 'U369'; src: url('u369.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { margin: var(--m, calc(1vw + 2rem)); }",
            "/* unclosed </style> .drop { display: none; }",
            ".eof[data-r=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w369-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w369-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave375_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3750_0375;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (pointer: fine) { @supports (aspect-ratio: 1) { .t\\:1[data-d=\"\u{00e7}\u{2600}\"] { width: calc(var(--w, calc(14px + 1rem)) * 2); background: url(\"c\\27 d.png\"); } } }",
            "@container grid (inline-size >= 24rem) { @layer core { :is(.u, .v\\:2):where(.w):has(> .e) { color: var(--fg, teal); } } }",
            "@font-face { font-family: 'U375'; src: url('u375.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".err\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { opacity: 0; }",
            ".eof[data-s=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w375-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w375-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave381_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3810_0381;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (display: subgrid) { .s\\:1[data-e=\"\u{00fc}\u{2605}\"] { width: calc(var(--w, calc(16px + 1rem)) * 2); background: url(\"d\\27 e.png\"); } } }",
            "@container feed (inline-size > 14rem) { @layer mods { :is(.k, .l\\:2):where(.m):has(> .n) { color: var(--fg, olive); } } }",
            "@font-face { font-family: 'U381'; src: url('u381.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".mal\\:3[title=\"</style>\" i][data-k= { margin: var(--m, calc(3vw + 1rem)); }",
            "/* unclosed </style> .gone { display: none; }",
            ".eof[data-t=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w381-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w381-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave387_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3870_0387;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U387'; src: url('u387.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w387-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w387-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave393_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3930_0393;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U393'; src: url('u393.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w393-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w393-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave399_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x3990_0399;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U399'; src: url('u399.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w399-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w399-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave405_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4050_0405;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U405'; src: url('u405.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w405-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w405-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave411_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4110_0411;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U411'; src: url('u411.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w411-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w411-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave417_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4170_0417;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U417'; src: url('u417.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w417-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w417-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave423_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4230_0423;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U423'; src: url('u423.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w423-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w423-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave429_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4290_0429;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U429'; src: url('u429.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w429-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w429-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave435_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4350_0435;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U435'; src: url('u435.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w435-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w435-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave441_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4410_0441;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U441'; src: url('u441.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w441-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w441-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave447_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4470_0447;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U447'; src: url('u447.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w447-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w447-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave453_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4530_0453;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U453'; src: url('u453.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w453-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w453-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave459_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4590_0459;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U459'; src: url('u459.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w459-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w459-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave465_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4650_0465;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U465'; src: url('u465.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w465-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w465-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave471_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4710_0471;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U471'; src: url('u471.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w471-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w471-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave477_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4770_0477;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U477'; src: url('u477.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w477-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w477-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave483_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4830_0483;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U483'; src: url('u483.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w483-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w483-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave489_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4890_0489;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U489'; src: url('u489.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w489-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w489-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave495_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x4950_0495;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U495'; src: url('u495.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w495-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w495-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave501_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5010_0501;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U501'; src: url('u501.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w501-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w501-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave507_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5070_0507;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U507'; src: url('u507.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w507-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w507-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave513_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5130_0513;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U513'; src: url('u513.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w513-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w513-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave519_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5190_0519;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U519'; src: url('u519.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w519-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w519-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave525_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5250_0525;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U525'; src: url('u525.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w525-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w525-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave531_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5310_0531;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U531'; src: url('u531.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w531-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w531-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave537_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5370_0537;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U537'; src: url('u537.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w537-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w537-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave543_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5430_0543;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U543'; src: url('u543.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w543-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w543-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave549_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5490_0549;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U549'; src: url('u549.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w549-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w549-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave555_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5550_0555;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U555'; src: url('u555.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w555-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w555-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave561_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5610_0561;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U561'; src: url('u561.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w561-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w561-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave567_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5670_0567;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U567'; src: url('u567.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w567-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w567-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave573_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5730_0573;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U573'; src: url('u573.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w573-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w573-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave579_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5790_0579;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U579'; src: url('u579.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w579-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w579-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave585_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5850_0585;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U585'; src: url('u585.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w585-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w585-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave591_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5910_0591;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U591'; src: url('u591.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w591-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w591-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave597_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x5970_0597;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U597'; src: url('u597.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w597-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w597-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave603_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6030_0603;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U603'; src: url('u603.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w603-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w603-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave609_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6090_0609;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U609'; src: url('u609.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w609-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w609-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave615_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6150_0615;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e4}\u{2603}\"] { width: calc(var(--w, calc(18px + 1rem)) * 2); background: url(\"e\\27 f.png\"); } } }",
            "@container card (min-width: 22rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, silver); } } }",
            "@font-face { font-family: 'U615'; src: url('u615.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w615-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w615-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave621_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6210_0621;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (display: flex) { .d\\:1[data-f=\"\u{00f6}\u{2602}\"] { width: calc(var(--w, calc(20px + 1rem)) * 2); background: url(\"g\\27 h.png\"); } } }",
            "@container card (min-width: 24rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, navy); } } }",
            "@font-face { font-family: 'U621'; src: url('u621.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w621-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w621-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave627_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6270_0627;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00fc}\u{2600}\"] { width: calc(var(--w, calc(22px + 1rem)) * 2); background: url(\"i\\27 j.png\"); } } }",
            "@container card (min-width: 26rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, teal); } } }",
            "@font-face { font-family: 'U627'; src: url('u627.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w627-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w627-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave633_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6330_0633;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (display: grid) { .d\\:1[data-f=\"\u{00e9}\u{2601}\"] { width: calc(var(--w, calc(24px + 1rem)) * 2); background: url(\"k\\27 l.png\"); } } }",
            "@container card (min-width: 28rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, lime); } } }",
            "@font-face { font-family: 'U633'; src: url('u633.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w633-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w633-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave639_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6390_0639;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: flex) { .d\\:1[data-f=\"\u{00ea}\u{2602}\"] { width: calc(var(--w, calc(26px + 1rem)) * 2); background: url(\"m\\27 n.png\"); } } }",
            "@container card (min-width: 30rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, gold); } } }",
            "@font-face { font-family: 'U639'; src: url('u639.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w639-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w639-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave645_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6450_0645;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (display: grid) { .d\\:1[data-f=\"\u{00eb}\u{2603}\"] { width: calc(var(--w, calc(28px + 1rem)) * 2); background: url(\"o\\27 p.png\"); } } }",
            "@container card (min-width: 32rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, cyan); } } }",
            "@font-face { font-family: 'U645'; src: url('u645.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w645-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w645-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave651_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6510_0651;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00ec}\u{2604}\"] { width: calc(var(--w, calc(30px + 1rem)) * 2); background: url(\"q\\27 r.png\"); } } }",
            "@container card (min-width: 34rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, pink); } } }",
            "@font-face { font-family: 'U651'; src: url('u651.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w651-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w651-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave657_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6570_0657;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (display: grid) { .d\\:1[data-f=\"\u{00ed}\u{2605}\"] { width: calc(var(--w, calc(32px + 1rem)) * 2); background: url(\"s\\27 t.png\"); } } }",
            "@container card (min-width: 36rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, gray); } } }",
            "@font-face { font-family: 'U657'; src: url('u657.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w657-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w657-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave663_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6630_0663;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: flex) { .d\\:1[data-f=\"\u{00ee}\u{2606}\"] { width: calc(var(--w, calc(34px + 1rem)) * 2); background: url(\"u\\27 v.png\"); } } }",
            "@container card (min-width: 38rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, olive); } } }",
            "@font-face { font-family: 'U663'; src: url('u663.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w663-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w663-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave669_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6690_0669;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (display: grid) { .d\\:1[data-f=\"\u{00ef}\u{2607}\"] { width: calc(var(--w, calc(36px + 1rem)) * 2); background: url(\"w\\27 x.png\"); } } }",
            "@container card (min-width: 40rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, maroon); } } }",
            "@font-face { font-family: 'U669'; src: url('u669.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w669-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w669-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave675_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6750_0675;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U675'; src: url('u675.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w675-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w675-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave681_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6810_0681;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U681'; src: url('u681.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w681-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w681-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave687_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6870_0687;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U687'; src: url('u687.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w687-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w687-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave693_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6930_0693;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U693'; src: url('u693.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w693-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w693-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave699_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x6990_0699;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U699'; src: url('u699.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w699-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w699-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave705_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7050_0705;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U705'; src: url('u705.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w705-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w705-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave711_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7110_0711;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U711'; src: url('u711.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w711-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w711-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave717_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7170_0717;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U717'; src: url('u717.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w717-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w717-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave723_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7230_0723;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U723'; src: url('u723.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w723-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w723-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave729_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7290_0729;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U729'; src: url('u729.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w729-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w729-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave735_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7350_0735;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U735'; src: url('u735.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w735-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w735-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave741_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7410_0741;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U741'; src: url('u741.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w741-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w741-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave747_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7470_0747;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U747'; src: url('u747.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w747-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w747-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave753_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7530_0753;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U753'; src: url('u753.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w753-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w753-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave759_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7590_0759;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U759'; src: url('u759.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w759-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w759-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave765_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7650_0765;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U765'; src: url('u765.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w765-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w765-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave771_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7710_0771;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U771'; src: url('u771.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w771-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w771-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave777_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7770_0777;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U777'; src: url('u777.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w777-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w777-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave783_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7830_0783;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U783'; src: url('u783.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w783-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w783-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave789_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7890_0789;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U789'; src: url('u789.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w789-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w789-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave795_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x7950_0795;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U795'; src: url('u795.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w795-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w795-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave801_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8010_0801;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U801'; src: url('u801.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w801-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w801-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave807_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8070_0807;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U807'; src: url('u807.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w807-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w807-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave813_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8130_0813;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U813'; src: url('u813.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w813-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w813-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave819_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8190_0819;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U819'; src: url('u819.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w819-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w819-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave825_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8250_0825;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U825'; src: url('u825.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w825-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w825-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave831_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8310_0831;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U831'; src: url('u831.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w831-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w831-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave837_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8370_0837;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U837'; src: url('u837.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w837-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w837-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave843_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8430_0843;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U843'; src: url('u843.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w843-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w843-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave849_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8490_0849;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U849'; src: url('u849.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w849-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w849-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave855_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8550_0855;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U855'; src: url('u855.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w855-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w855-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave861_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8610_0861;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U861'; src: url('u861.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w861-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w861-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave867_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8670_0867;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U867'; src: url('u867.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w867-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w867-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave873_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8730_0873;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U873'; src: url('u873.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w873-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w873-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave879_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8790_0879;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U879'; src: url('u879.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w879-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w879-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave885_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8850_0885;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U885'; src: url('u885.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w885-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w885-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave891_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8910_0891;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U891'; src: url('u891.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w891-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w891-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave897_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x8970_0897;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U897'; src: url('u897.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w897-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w897-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave903_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9030_0903;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U903'; src: url('u903.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w903-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w903-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave909_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9090_0909;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U909'; src: url('u909.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w909-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w909-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave915_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9150_0915;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U915'; src: url('u915.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w915-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w915-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave921_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9210_0921;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U921'; src: url('u921.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w921-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w921-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave927_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9270_0927;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U927'; src: url('u927.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w927-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w927-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave933_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9330_0933;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U933'; src: url('u933.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w933-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w933-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave939_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9390_0939;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U939'; src: url('u939.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w939-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w939-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave945_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9450_0945;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U945'; src: url('u945.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w945-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w945-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave951_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9510_0951;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U951'; src: url('u951.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w951-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w951-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave957_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9570_0957;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U957'; src: url('u957.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w957-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w957-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave963_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9630_0963;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U963'; src: url('u963.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w963-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w963-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave974_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9740_0974;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U974'; src: url('u974.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w974-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w974-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave980_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9800_0980;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U980'; src: url('u980.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w980-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w980-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave986_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9860_0986;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U986'; src: url('u986.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w986-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w986-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave992_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9920_0992;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U992'; src: url('u992.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w992-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w992-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave998_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x9980_0998;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U998'; src: url('u998.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w998-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w998-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1004_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1004_1004;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1004'; src: url('u1004.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1004-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1004-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1010_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1010_1010;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1010'; src: url('u1010.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1010-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1010-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1016_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1016_1016;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1016'; src: url('u1016.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1016-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1016-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1022_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1022_1022;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1022'; src: url('u1022.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1022-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1022-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1028_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1028_1028;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1028'; src: url('u1028.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1028-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1028-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1034_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1034_1034;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1034'; src: url('u1034.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1034-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1034-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1040_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1040_1040;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1040'; src: url('u1040.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1040-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1040-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1046_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1046_1046;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1046'; src: url('u1046.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1046-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1046-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1052_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1052_1052;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1052'; src: url('u1052.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1052-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1052-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1058_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1058_1058;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1058'; src: url('u1058.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1058-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1058-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1063_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1063_1063;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1063'; src: url('u1063.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1063-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1063-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1069_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1069_1069;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1069'; src: url('u1069.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1069-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1069-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1075_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1075_1075;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1075'; src: url('u1075.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1075-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1075-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1081_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1081_1081;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1081'; src: url('u1081.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1081-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1081-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1087_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1087_1087;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1087'; src: url('u1087.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1087-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1087-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1093_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1093_1093;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1093'; src: url('u1093.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1093-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1093-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1099_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1099_1099;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1099'; src: url('u1099.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1099-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1099-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1105_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1105_1105;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1105'; src: url('u1105.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1105-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1105-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1111_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1111_1111;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1111'; src: url('u1111.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1111-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1111-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1117_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1117_1117;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1117'; src: url('u1117.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1117-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1117-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1123_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1123_1123;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1123'; src: url('u1123.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1123-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1123-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1129_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1129_1129;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1129'; src: url('u1129.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1129-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1129-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1135_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1135_1135;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1135'; src: url('u1135.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1135-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1135-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1141_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1141_1141;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1141'; src: url('u1141.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1141-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1141-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1147_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1147_1147;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1147'; src: url('u1147.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1147-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1147-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1154_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1154_1154;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1154'; src: url('u1154.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1154-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1154-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1159_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1159_1159;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1159'; src: url('u1159.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1159-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1159-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1166_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1166_1166;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1166'; src: url('u1166.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1166-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1166-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1172_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1172_1172;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1172'; src: url('u1172.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1172-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1172-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1178_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1178_1178;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1178'; src: url('u1178.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1178-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1178-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1184_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1184_1184;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1184'; src: url('u1184.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1184-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1184-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1190_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1190_1190;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1190'; src: url('u1190.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1190-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1190-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1197_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1197_1197;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1197'; src: url('u1197.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1197-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1197-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1203_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1203_1203;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1203'; src: url('u1203.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1203-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1203-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1209_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1209_1209;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1209'; src: url('u1209.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1209-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1209-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1215_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1215_1215;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1215'; src: url('u1215.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1215-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1215-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1221_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1221_1221;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1221'; src: url('u1221.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1221-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1221-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1227_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1227_1227;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1227'; src: url('u1227.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1227-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1227-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1233_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1233_1233;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1233'; src: url('u1233.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1233-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1233-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1239_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1239_1239;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1239'; src: url('u1239.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1239-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1239-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1245_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1245_1245;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1245'; src: url('u1245.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1245-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1245-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1250_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1250_1250;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1250'; src: url('u1250.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1250-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1250-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1255_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1255_1255;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1255'; src: url('u1255.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1255-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1255-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1260_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1260_1260;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1260'; src: url('u1260.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1260-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1260-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1265_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1265_1265;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1265'; src: url('u1265.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1265-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1265-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1270_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1270_1270;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1270'; src: url('u1270.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1270-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1270-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1275_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1275_1275;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1275'; src: url('u1275.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1275-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1275-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1280_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1280_1280;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1280'; src: url('u1280.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1280-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1280-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1285_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1285_1285;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1285'; src: url('u1285.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1285-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1285-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1290_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1290_1290;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1290'; src: url('u1290.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1290-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1290-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1297_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1297_1297;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1297'; src: url('u1297.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1297-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1297-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1303_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1303_1303;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1303'; src: url('u1303.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
			let css = if i % 6 == 0 {
                format!("{r1} .w1303-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1303-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1309_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1309_1309;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (display: grid) { .d\\:1[data-f=\"\u{00f1}\u{2608}\"] { width: calc(var(--w, calc(38px + 1rem)) * 2); background: url(\"y\\27 z.png\"); } } }",
            "@container card (min-width: 42rem) { @layer tokens { :is(.a, .b\\:2):where(.c):has(> .d) { color: var(--fg, aqua); } } }",
            "@font-face { font-family: 'U1309'; src: url('u1309.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:3[title=\"</style>\" i][data-k= { padding: var(--p, calc(2vw + 1rem)); }",
            "/* unclosed </style> .skip { display: none; }",
            ".eof[data-u=\"open { background: url('eof",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1309-{i} {{ padding: calc(var(--p, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1309-{i} {{ border: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1315_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1315_1315;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (container-type: inline-size) { .e\\:1[data-g=\"\u{00fc}\u{260a}\"] { height: calc(var(--h, calc(24px + 2rem)) * 2); background: url(\"w\\27 x.webp\"); } } }",
            "@container nav (min-width: 36rem) { @layer base { :is(.m, .n\\:2):where(.o):has(> .p) { background-color: var(--bg, navy); } } }",
            "@font-face { font-family: 'U1315'; src: url('u1315.woff2') format('woff2'); unicode-range: U+0030-007A, U+2600-26FF; }",
            ".bad\\:4[title=\"</style>\" i][data-m= { margin: var(--m, calc(3vh + 1rem)); }",
            "/* unclosed </style> .skip2 { visibility: hidden; }",
            ".eof[data-v=\"open { background: url('eof2",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1315-{i} {{ margin: calc(var(--m, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1315-{i} {{ outline: 0; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1321_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1321_1321;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (aspect-ratio: 1) { .f\\:1[data-h=\"\u{00e4}\u{260b}\"] { max-width: calc(var(--mw, calc(32px + 3rem)) * 2); background: url(\"v\\27 w.svg\"); } } }",
            "@container hero (min-width: 48rem) { @layer layout { :is(.q, .r\\:2):where(.s):has(> .t) { border-color: var(--bc, teal); } } }",
            "@font-face { font-family: 'U1321'; src: url('u1321.woff2') format('woff2'); unicode-range: U+0041-005A, U+2600-26FF; }",
            ".bad\\:5[title=\"</style>\" i][data-n= { gap: var(--g, calc(4vw + 1rem)); }",
            "/* unclosed </style> .skip3 { opacity: 0; }",
            ".eof[data-w=\"open { background: url('eof3",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1321-{i} {{ gap: calc(var(--g, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1321-{i} {{ display: flex; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1327_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1327_1327;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (orientation: landscape) { @supports (grid-template-columns: subgrid) { .g\\:1[data-j=\"\u{00f6}\u{260d}\"] { min-width: calc(var(--mn, calc(28px + 4rem)) * 2); background: url(\"t\\27 u.png\"); } } }",
            "@container main (min-width: 56rem) { @layer theme { :is(.u, .v\\:2):where(.w):has(> .x) { fill: var(--fl, olive); } } }",
            "@font-face { font-family: 'U1327'; src: url('u1327.woff2') format('woff2'); unicode-range: U+0061-007A, U+2600-26FF; }",
            ".bad\\:6[title=\"</style>\" i][data-p= { inset: var(--in, calc(5vh + 1rem)); }",
            "/* unclosed </style> .skip4 { pointer-events: none; }",
            ".eof[data-x=\"open { background: url('eof4",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1327-{i} {{ inset: calc(var(--in, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1327-{i} {{ display: grid; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1333_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1333_1333;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (color: oklch(0.7 0.1 200)) { .h\\:1[data-k=\"\u{00eb}\u{2610}\"] { min-height: calc(var(--mh, calc(20px + 5rem)) * 2); background: url(\"s\\27 t.avif\"); } } }",
            "@container side (min-width: 28rem) { @layer util { :is(.x, .y\\:2):where(.z):has(> .a) { stroke: var(--sk, coral); } } }",
            "@font-face { font-family: 'U1333'; src: url('u1333.woff2') format('woff2'); unicode-range: U+0021-007F, U+2600-26FF; }",
            ".bad\\:7[title=\"</style>\" i][data-q= { top: var(--tp, calc(6vw + 1rem)); }",
            "/* unclosed </style> .skip5 { user-select: none; }",
            ".eof[data-y=\"open { background: url('eof5",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1333-{i} {{ top: calc(var(--tp, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1333-{i} {{ position: relative; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1339_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1339_1339;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (text-wrap: balance) { .i\\:1[data-l=\"\u{00ef}\u{2611}\"] { max-height: calc(var(--xl, calc(16px + 6rem)) * 2); background: url(\"r\\27 s.png\"); } } }",
            "@container card (min-width: 64rem) { @layer comp { :is(.a1, .b1\\:2):where(.c1):has(> .d1) { accent-color: var(--ac, gold); } } }",
            "@font-face { font-family: 'U1339'; src: url('u1339.woff2') format('woff2'); unicode-range: U+0020-007E, U+2600-26FF; }",
            ".bad\\:8[title=\"</style>\" i][data-r= { left: var(--lf, calc(7vh + 1rem)); }",
            "/* unclosed </style> .skip6 { content-visibility: auto; }",
            ".eof[data-z=\"open { background: url('eof6",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1339-{i} {{ left: calc(var(--lf, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1339-{i} {{ z-index: 1; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1345_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1345_1345;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (scroll-snap-type: y mandatory) { .j\\:1[data-m=\"\u{00f4}\u{2612}\"] { right: calc(var(--rt, calc(12px + 7rem)) * 2); background: url(\"q\\27 r.webp\"); } } }",
            "@container page (min-width: 72rem) { @layer state { :is(.e1, .f1\\:2):where(.g1):has(> .h1) { outline-color: var(--oc, lime); } } }",
            "@font-face { font-family: 'U1345'; src: url('u1345.woff2') format('woff2'); unicode-range: U+0030-0039, U+2600-26FF; }",
            ".bad\\:9[title=\"</style>\" i][data-s= { bottom: var(--bt, calc(8vw + 1rem)); }",
            "/* unclosed </style> .skip7 { touch-action: manipulation; }",
            ".eof[data-a=\"open { background: url('eof7",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1345-{i} {{ bottom: calc(var(--bt, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1345-{i} {{ overflow: hidden; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1351_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1351_1351;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (display: contents) { .k\\:1[data-n=\"\u{00ea}\u{2613}\"] { flex: calc(var(--fl, calc(8px + 8rem)) * 1); background: url(\"p\\27 q.png\"); } } }",
            "@container app (min-width: 80rem) { @layer reset { :is(.k1, .l1\\:2):where(.m1):has(> .n1) { caret-color: var(--cc, peru); } } }",
            "@font-face { font-family: 'U1351'; src: url('u1351.woff2') format('woff2'); unicode-range: U+0040-007E, U+2600-26FF; }",
            ".bad\\:10[title=\"</style>\" i][data-t= { order: var(--or, calc(9vw + 1rem)); }",
            "/* unclosed </style> .skip8 { isolation: isolate; }",
            ".eof[data-b=\"open { background: url('eof8",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1351-{i} {{ order: calc(var(--or, 0) + 1);")
            } else {
                format!("{r1} {r2} .w1351-{i} {{ float: left; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1357_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1357_1357;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (backdrop-filter: blur(4px)) { .l\\:1[data-o=\"\u{00eb}\u{2614}\"] { flex-basis: calc(var(--fb, calc(4px + 9rem)) * 1); background: url(\"o\\27 p.svg\"); } } }",
            "@container view (min-width: 90rem) { @layer overrides { :is(.o1, .p1\\:2):where(.q1):has(> .r1) { tab-size: var(--ts, 4); } } }",
            "@font-face { font-family: 'U1357'; src: url('u1357.woff2') format('woff2'); unicode-range: U+0041-007A, U+2600-26FF; }",
            ".bad\\:11[title=\"</style>\" i][data-u= { z-index: var(--zi, calc(10 + 2)); }",
            "/* unclosed </style> .skip9 { contain: layout; }",
            ".eof[data-c=\"open { background: url('eof9",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1357-{i} {{ z-index: calc(var(--zi, 0) + 1);")
            } else {
                format!("{r1} {r2} .w1357-{i} {{ clear: both; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1363_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1363_1363;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (mask-image: linear-gradient(black, transparent)) { .m\\:1[data-p=\"\u{00ec}\u{2615}\"] { flex-grow: calc(var(--fg, calc(1 + 1)) * 1); background: url(\"n\\27 o.avif\"); } } }",
            "@container pane (min-width: 96rem) { @layer theme2 { :is(.s1, .t1\\:2):where(.u1):has(> .v1) { line-height: var(--lh, 1.5); } } }",
            "@font-face { font-family: 'U1363'; src: url('u1363.woff2') format('woff2'); unicode-range: U+0061-007A, U+2600-26FF; }",
            ".bad\\:12[title=\"</style>\" i][data-v= { row-gap: var(--rg, calc(1vw + 2px)); }",
            "/* unclosed </style> .skip10 { resize: both; }",
            ".eof[data-d=\"open { background: url('eof10",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1363-{i} {{ row-gap: calc(var(--rg, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1363-{i} {{ cursor: pointer; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1369_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1369_1369;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: fast) { @supports (scroll-behavior: smooth) { .n\\:1[data-q=\"\u{00ed}\u{2616}\"] { flex-shrink: calc(var(--fs, calc(0 + 1)) * 1); background: url(\"m\\27 n.png\"); } } }",
            "@container modal (min-width: 100rem) { @layer skin { :is(.w1, .x1\\:2):where(.y1):has(> .z1) { letter-spacing: var(--ls, 0.02em); } } }",
            "@font-face { font-family: 'U1369'; src: url('u1369.woff2') format('woff2'); unicode-range: U+0030-0039, U+2600-26FF; }",
            ".bad\\:13[title=\"</style>\" i][data-w= { column-gap: var(--cg, calc(2vw + 4px)); }",
            "/* unclosed </style> .skip11 { appearance: none; }",
            ".eof[data-e=\"open { background: url('eof11",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
			let css = if i % 6 == 0 {
                format!("{r1} .w1369-{i} {{ column-gap: calc(var(--cg, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1369-{i} {{ visibility: visible; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1375_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1375_1375;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (monochrome: 0) { @supports (overscroll-behavior: contain) { .o\\:1[data-r=\"\u{00ee}\u{2617}\"] { word-spacing: calc(var(--ws, calc(1px + 1px)) * 1); background: url(\"l\\27 m.webp\"); } } }",
            "@container sheet (min-width: 110rem) { @layer print { :is(.a2, .b2\\:2):where(.c2):has(> .d2) { text-indent: var(--ti, 1rem); } } }",
            "@font-face { font-family: 'U1375'; src: url('u1375.woff2') format('woff2'); unicode-range: U+0041-005A, U+2600-26FF; }",
            ".bad\\:14[title=\"</style>\" i][data-x= { inline-size: var(--is, calc(10vw + 2px)); }",
            "/* unclosed </style> .skip12 { mix-blend-mode: multiply; }",
            ".eof[data-f=\"open { background: url('eof12",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1375-{i} {{ inline-size: calc(var(--is, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1375-{i} {{ backface-visibility: hidden; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1381_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1381_1381;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-align: balance) { .p\\:1[data-s=\"\u{00ef}\u{2618}\"] { block-size: calc(var(--bs, calc(2px + 2px)) * 1); background: url(\"k\\27 l.avif\"); } } }",
            "@container card2 (min-width: 120rem) { @layer screen { :is(.e2, .f2\\:2):where(.g2):has(> .h2) { scroll-margin: var(--sm, 1rem); } } }",
            "@font-face { font-family: 'U1381'; src: url('u1381.woff2') format('woff2'); unicode-range: U+0061-007A, U+2600-26FF; }",
            ".bad\\:15[title=\"</style>\" i][data-y= { padding-inline: var(--pi, calc(12vw + 2px)); }",
            "/* unclosed </style> .skip13 { shape-outside: circle(); }",
            ".eof[data-g=\"open { background: url('eof13",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1381-{i} {{ padding-inline: calc(var(--pi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1381-{i} {{ perspective: 1000px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1387_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1387_1387;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (resolution: 2dppx) { @supports (text-decoration-thickness: from-font) { .q\\:1[data-t=\"\u{00f4}\u{2619}\"] { margin-inline: calc(var(--mi, calc(3px + 3px)) * 1); background: url(\"j\\27 k.svg\"); } } }",
            "@container hero2 (min-width: 130rem) { @layer layout2 { :is(.i2, .j2\\:2):where(.k2):has(> .l2) { scroll-padding: var(--sp, 2rem); } } }",
            "@font-face { font-family: 'U1387'; src: url('u1387.woff2') format('woff2'); unicode-range: U+0030-007A, U+2600-26FF; }",
            ".bad\\:16[title=\"</style>\" i][data-z= { margin-block: var(--mb, calc(14vh + 2px)); }",
            "/* unclosed </style> .skip14 { clip-path: inset(0); }",
            ".eof[data-h=\"open { background: url('eof14",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1387-{i} {{ margin-block: calc(var(--mb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1387-{i} {{ transform: translateZ(0); }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1393_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1393_1393;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (overflow-clip-margin: 1rem) { .r\\:1[data-u=\"\u{00fb}\u{261d}\"] { padding-block: calc(var(--pb, calc(4px + 2px)) * 1); background: url(\"m\\27 n.svg\"); } } }",
            "@container card3 (min-width: 140rem) { @layer theme3 { :is(.m3, .n3\\:3):where(.o3):has(> .p3) { scroll-margin: var(--sm, 3rem); } } }",
            "@font-face { font-family: 'U1393'; src: url('u1393.woff2') format('woff2'); unicode-range: U+0031-007B, U+2601-26FE; }",
            ".bad\\:17[title=\"</style>\" i][data-a= { inset-block: var(--ib, calc(15vh + 3px)); }",
            "/* unclosed </style> .skip15 { filter: blur(0); }",
            ".eof[data-i=\"open { background: url('eof15",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1393-{i} {{ inset-block: calc(var(--ib, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1393-{i} {{ will-change: transform; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1399_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1399_1399;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (text-wrap: balance) { .s\\:1[data-v=\"\u{00fc}\u{261e}\"] { margin-block: calc(var(--mb, calc(5px + 1px)) * 1); background: url(\"p\\27 q.svg\"); } } }",
            "@container nav4 (min-width: 150rem) { @layer base4 { :is(.p4, .q4\\:4):where(.r4):has(> .s4) { gap: var(--gp, 2rem); } } }",
            "@font-face { font-family: 'U1399'; src: url('u1399.woff2') format('woff2'); unicode-range: U+0032-007C, U+2602-26FD; }",
            ".bad\\:18[title=\"</style>\" i][data-b= { inset-inline: var(--ii, calc(16vh + 4px)); }",
            "/* unclosed </style> .skip16 { opacity: 1; }",
            ".eof[data-j=\"open { background: url('eof16",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1399-{i} {{ inset-inline: calc(var(--ii, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1399-{i} {{ contain: layout; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1405_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1405_1405;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (text-box-trim: both) { .t\\:1[data-w=\"\u{00fd}\u{261f}\"] { padding-inline: calc(var(--pi, calc(6px + 1px)) * 1); background: url(\"r\\27 s.svg\"); } } }",
            "@container pane5 (min-width: 160rem) { @layer grid5 { :is(.q5, .r5\\:5):where(.s5):has(> .t5) { row-gap: var(--rg, 2rem); } } }",
            "@font-face { font-family: 'U1405'; src: url('u1405.woff2') format('woff2'); unicode-range: U+0033-007D, U+2603-26FC; }",
            ".bad\\:19[title=\"</style>\" i][data-c= { scroll-margin-block: var(--smb, calc(17vh + 5px)); }",
            "/* unclosed </style> .skip17 { isolation: isolate; }",
            ".eof[data-k=\"open { background: url('eof17",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1405-{i} {{ scroll-margin-block: calc(var(--smb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1405-{i} {{ content-visibility: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1411_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1411_1411;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (anchor-name: --a) { .u\\:1[data-x=\"\u{00fe}\u{2620}\"] { margin-inline: calc(var(--mi, calc(7px + 1px)) * 1); background: url(\"t\\27 u.svg\"); } } }",
            "@container feed6 (min-width: 170rem) { @layer util6 { :is(.r6, .s6\\:6):where(.t6):has(> .u6) { column-gap: var(--cg, 2rem); } } }",
            "@font-face { font-family: 'U1411'; src: url('u1411.woff2') format('woff2'); unicode-range: U+0034-007E, U+2604-26FB; }",
            ".bad\\:20[title=\"</style>\" i][data-d= { scroll-padding-inline: var(--spi, calc(18vh + 6px)); }",
            "/* unclosed </style> .skip18 { pointer-events: none; }",
            ".eof[data-l=\"open { background: url('eof18",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1411-{i} {{ scroll-padding-inline: calc(var(--spi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1411-{i} {{ touch-action: manipulation; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1417_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1417_1417;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: fast) { @supports (position-anchor: --a) { .v\\:1[data-y=\"\u{00ff}\u{2621}\"] { padding-block: calc(var(--pb, calc(8px + 1px)) * 1); background: url(\"u\\27 v.svg\"); } } }",
            "@container hero7 (min-width: 180rem) { @layer layout7 { :is(.s7, .t7\\:7):where(.u7):has(> .v7) { margin-inline: var(--mi, 2rem); } } }",
            "@font-face { font-family: 'U1417'; src: url('u1417.woff2') format('woff2'); unicode-range: U+0035-007F, U+2605-26FA; }",
            ".bad\\:21[title=\"</style>\" i][data-e= { scroll-padding-block: var(--spb, calc(19vh + 7px)); }",
            "/* unclosed </style> .skip19 { user-select: none; }",
            ".eof[data-m=\"open { background: url('eof19",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1417-{i} {{ scroll-padding-block: calc(var(--spb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1417-{i} {{ overscroll-behavior: contain; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1423_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1423_1423;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (view-transition-name: auto) { .w\\:1[data-z=\"\u{00e9}\u{2622}\"] { margin-block: calc(var(--mb, calc(9px + 1px)) * 1); background: url(\"v\\27 w.svg\"); } } }",
            "@container side8 (min-width: 190rem) { @layer comp8 { :is(.t8, .u8\\:8):where(.v8):has(> .w8) { padding-block: var(--pb, 2rem); } } }",
            "@font-face { font-family: 'U1423'; src: url('u1423.woff2') format('woff2'); unicode-range: U+0036-007E, U+2606-26F9; }",
            ".bad\\:22[title=\"</style>\" i][data-f= { scroll-margin-inline: var(--smi, calc(20vh + 8px)); }",
            "/* unclosed </style> .skip20 { mix-blend-mode: normal; }",
            ".eof[data-n=\"open { background: url('eof20",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1423-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1423-{i} {{ backdrop-filter: blur(2px); }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1429_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1429_1429;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (timeline-scope: --t) { .x\\:1[data-a=\"\u{00ea}\u{2623}\"] { padding-inline: calc(var(--pi, calc(10px + 1px)) * 1); background: url(\"w\\27 x.svg\"); } } }",
            "@container dialog9 (min-width: 200rem) { @layer mod9 { :is(.u9, .v9\\:9):where(.w9):has(> .x9) { margin-block: var(--mb, 2rem); } } }",
            "@font-face { font-family: 'U1429'; src: url('u1429.woff2') format('woff2'); unicode-range: U+0037-007E, U+2607-26F8; }",
            ".bad\\:23[title=\"</style>\" i][data-g= { inset-block: var(--ib, calc(21vh + 9px)); }",
            "/* unclosed </style> .skip21 { appearance: none; }",
            ".eof[data-o=\"open { background: url('eof21",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1429-{i} {{ inset-block: calc(var(--ib, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1429-{i} {{ mask-mode: alpha; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1434_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1434_1434;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (overflow-block: scroll) { @supports (scroll-timeline-name: --s) { .y\\:1[data-b=\"\u{00eb}\u{2624}\"] { margin-inline: calc(var(--mi, calc(11px + 1px)) * 1); background: url(\"x\\27 y.svg\"); } } }",
            "@container modal10 (min-width: 210rem) { @layer skin10 { :is(.v10, .w10\\:10):where(.x10):has(> .y10) { padding-inline: var(--pi, 2rem); } } }",
            "@font-face { font-family: 'U1434'; src: url('u1434.woff2') format('woff2'); unicode-range: U+0038-007E, U+2608-26F7; }",
            ".bad\\:24[title=\"</style>\" i][data-h= { inset-inline: var(--ii, calc(22vh + 10px)); }",
            "/* unclosed </style> .skip22 { resize: both; }",
            ".eof[data-p=\"open { background: url('eof22",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1434-{i} {{ inset-inline: calc(var(--ii, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1434-{i} {{ scroll-snap-type: y mandatory; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1440_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1440_1440;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (overflow-inline: scroll) { @supports (animation-timeline: view()) { .z\\:1[data-c=\"\u{00ec}\u{2625}\"] { padding-block: calc(var(--pb, calc(12px + 1px)) * 1); background: url(\"y\\27 z.svg\"); } } }",
            "@container toast11 (min-width: 220rem) { @layer skin11 { :is(.w11, .x11\\:11):where(.y11):has(> .z11) { gap: var(--gp, 3rem); } } }",
            "@font-face { font-family: 'U1440'; src: url('u1440.woff2') format('woff2'); unicode-range: U+0039-007E, U+2609-26F6; }",
            ".bad\\:25[title=\"</style>\" i][data-i= { margin-block: var(--mb, calc(23vh + 11px)); }",
            "/* unclosed </style> .skip23 { writing-mode: horizontal-tb; }",
            ".eof[data-q=\"open { background: url('eof23",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1440-{i} {{ margin-block: calc(var(--mb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1440-{i} {{ text-underline-offset: 2px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1446_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1446_1446;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (interpolate-size: allow-keywords) { .a\\:2[data-d=\"\u{00ed}\u{2626}\"] { margin-inline: calc(var(--mi, calc(13px + 1px)) * 1); background: url(\"z\\27 a.svg\"); } } }",
            "@container card12 (min-width: 230rem) { @layer skin12 { :is(.x12, .y12\\:12):where(.z12):has(> .a12) { row-gap: var(--rg, 3rem); } } }",
            "@font-face { font-family: 'U1446'; src: url('u1446.woff2') format('woff2'); unicode-range: U+003A-007E, U+260A-26F5; }",
            ".bad\\:26[title=\"</style>\" i][data-j= { padding-block: var(--pb, calc(24vh + 12px)); }",
            "/* unclosed </style> .skip24 { tab-size: 4; }",
            ".eof[data-r=\"open { background: url('eof24",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1446-{i} {{ padding-block: calc(var(--pb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1446-{i} {{ hyphens: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1452_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1452_1452;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (field-sizing: content) { .b\\:2[data-e=\"\u{00ee}\u{2627}\"] { padding-inline: calc(var(--pi, calc(14px + 1px)) * 1); background: url(\"a\\27 b.svg\"); } } }",
            "@container panel13 (min-width: 240rem) { @layer skin13 { :is(.y13, .z13\\:13):where(.a13):has(> .b13) { column-gap: var(--cg, 3rem); } } }",
            "@font-face { font-family: 'U1452'; src: url('u1452.woff2') format('woff2'); unicode-range: U+003B-007E, U+260B-26F4; }",
            ".bad\\:27[title=\"</style>\" i][data-k= { scroll-margin-block: var(--smb, calc(25vh + 13px)); }",
            "/* unclosed </style> .skip25 { caret-color: auto; }",
            ".eof[data-s=\"open { background: url('eof25",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1452-{i} {{ scroll-margin-block: calc(var(--smb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1452-{i} {{ forced-color-adjust: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1458_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1458_1458;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-align: match-parent) { .c\\:2[data-f=\"\u{00ef}\u{2628}\"] { margin-block: calc(var(--mb, calc(15px + 1px)) * 1); background: url(\"b\\27 c.svg\"); } } }",
            "@container sheet14 (min-width: 250rem) { @layer skin14 { :is(.z14, .a14\\:14):where(.b14):has(> .c14) { gap: var(--gp, 4rem); } } }",
            "@font-face { font-family: 'U1458'; src: url('u1458.woff2') format('woff2'); unicode-range: U+003C-007E, U+260C-26F3; }",
            ".bad\\:28[title=\"</style>\" i][data-l= { scroll-padding-inline: var(--spi, calc(26vh + 14px)); }",
            "/* unclosed </style> .skip26 { accent-color: auto; }",
            ".eof[data-t=\"open { background: url('eof26",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1458-{i} {{ scroll-padding-inline: calc(var(--spi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1458-{i} {{ print-color-adjust: exact; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1464_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1464_1464;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2629}\"] { padding-block: calc(var(--pb, calc(16px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer15 (min-width: 260rem) { @layer skin15 { :is(.a15, .b15\\:15):where(.c15):has(> .d15) { margin-inline: var(--mi, 4rem); } } }",
            "@font-face { font-family: 'U1464'; src: url('u1464.woff2') format('woff2'); unicode-range: U+003D-007E, U+260D-26F2; }",
            ".bad\\:29[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(27vh + 15px)); }",
            "/* unclosed </style> .skip27 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof27",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1464-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1464-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1470_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1470_1470;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262a}\"] { padding-block: calc(var(--pb, calc(17px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer16 (min-width: 264rem) { @layer skin16 { :is(.a16, .b16\\:16):where(.c16):has(> .d16) { margin-inline: var(--mi, 5rem); } } }",
            "@font-face { font-family: 'U1470'; src: url('u1470.woff2') format('woff2'); unicode-range: U+003E-007E, U+260E-26F3; }",
            ".bad\\:30[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(28vh + 16px)); }",
            "/* unclosed </style> .skip28 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof28",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1470-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1470-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1476_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1476_1476;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262b}\"] { padding-block: calc(var(--pb, calc(18px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer17 (min-width: 268rem) { @layer skin17 { :is(.a17, .b17\\:17):where(.c17):has(> .d17) { margin-inline: var(--mi, 6rem); } } }",
            "@font-face { font-family: 'U1476'; src: url('u1476.woff2') format('woff2'); unicode-range: U+003F-007E, U+260F-26F4; }",
            ".bad\\:31[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(29vh + 17px)); }",
            "/* unclosed </style> .skip29 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof29",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1476-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1476-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1482_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1482_1482;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262c}\"] { padding-block: calc(var(--pb, calc(19px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer18 (min-width: 272rem) { @layer skin18 { :is(.a18, .b18\\:18):where(.c18):has(> .d18) { margin-inline: var(--mi, 7rem); } } }",
            "@font-face { font-family: 'U1482'; src: url('u1482.woff2') format('woff2'); unicode-range: U+0040-007E, U+2610-26F5; }",
            ".bad\\:32[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(30vh + 18px)); }",
            "/* unclosed </style> .skip30 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof30",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1482-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1482-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1488_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1488_1488;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262d}\"] { padding-block: calc(var(--pb, calc(20px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer19 (min-width: 276rem) { @layer skin19 { :is(.a19, .b19\\:19):where(.c19):has(> .d19) { margin-inline: var(--mi, 8rem); } } }",
            "@font-face { font-family: 'U1488'; src: url('u1488.woff2') format('woff2'); unicode-range: U+0041-007E, U+2611-26F6; }",
            ".bad\\:33[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(31vh + 19px)); }",
            "/* unclosed </style> .skip31 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof31",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1488-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1488-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1495_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1495_1495;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262e}\"] { padding-block: calc(var(--pb, calc(21px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer20 (min-width: 280rem) { @layer skin20 { :is(.a20, .b20\\:20):where(.c20):has(> .d20) { margin-inline: var(--mi, 9rem); } } }",
            "@font-face { font-family: 'U1495'; src: url('u1495.woff2') format('woff2'); unicode-range: U+0042-007E, U+2612-26F7; }",
            ".bad\\:34[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(32vh + 20px)); }",
            "/* unclosed </style> .skip32 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof32",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1495-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1495-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1501_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1501_1501;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{262f}\"] { padding-block: calc(var(--pb, calc(22px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer21 (min-width: 284rem) { @layer skin21 { :is(.a21, .b21\\:21):where(.c21):has(> .d21) { margin-inline: var(--mi, 10rem); } } }",
            "@font-face { font-family: 'U1501'; src: url('u1501.woff2') format('woff2'); unicode-range: U+0043-007E, U+2613-26F8; }",
            ".bad\\:35[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(33vh + 21px)); }",
            "/* unclosed </style> .skip33 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof33",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1501-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1501-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1507_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1507_1507;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2630}\"] { padding-block: calc(var(--pb, calc(23px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer22 (min-width: 288rem) { @layer skin22 { :is(.a22, .b22\\:22):where(.c22):has(> .d22) { margin-inline: var(--mi, 11rem); } } }",
            "@font-face { font-family: 'U1507'; src: url('u1507.woff2') format('woff2'); unicode-range: U+0044-007E, U+2614-26F9; }",
            ".bad\\:36[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(34vh + 22px)); }",
            "/* unclosed </style> .skip34 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof34",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1507-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1507-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1513_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1513_1513;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2631}\"] { padding-block: calc(var(--pb, calc(24px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer23 (min-width: 292rem) { @layer skin23 { :is(.a23, .b23\\:23):where(.c23):has(> .d23) { margin-inline: var(--mi, 12rem); } } }",
            "@font-face { font-family: 'U1513'; src: url('u1513.woff2') format('woff2'); unicode-range: U+0045-007E, U+2615-26FA; }",
            ".bad\\:37[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(35vh + 23px)); }",
            "/* unclosed </style> .skip35 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof35",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1513-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1513-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1519_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1519_1519;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2632}\"] { padding-block: calc(var(--pb, calc(25px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer24 (min-width: 296rem) { @layer skin24 { :is(.a24, .b24\\:24):where(.c24):has(> .d24) { margin-inline: var(--mi, 13rem); } } }",
            "@font-face { font-family: 'U1519'; src: url('u1519.woff2') format('woff2'); unicode-range: U+0046-007E, U+2616-26FB; }",
            ".bad\\:38[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(36vh + 24px)); }",
            "/* unclosed </style> .skip36 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof36",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1519-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1519-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1525_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1525_1525;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2633}\"] { padding-block: calc(var(--pb, calc(26px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer25 (min-width: 300rem) { @layer skin25 { :is(.a25, .b25\\:25):where(.c25):has(> .d25) { margin-inline: var(--mi, 14rem); } } }",
            "@font-face { font-family: 'U1525'; src: url('u1525.woff2') format('woff2'); unicode-range: U+0047-007E, U+2617-26FC; }",
            ".bad\\:39[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(37vh + 25px)); }",
            "/* unclosed </style> .skip37 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof37",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1525-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1525-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1531_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1531_1531;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .d\\:2[data-g=\"\u{00f0}\u{2634}\"] { padding-block: calc(var(--pb, calc(27px + 1px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer26 (min-width: 304rem) { @layer skin26 { :is(.a26, .b26\\:26):where(.c26):has(> .d26) { margin-inline: var(--mi, 15rem); } } }",
            "@font-face { font-family: 'U1531'; src: url('u1531.woff2') format('woff2'); unicode-range: U+0048-007E, U+2618-26FD; }",
            ".bad\\:40[title=\"</style>\" i][data-m= { scroll-margin-inline: var(--smi, calc(38vh + 26px)); }",
            "/* unclosed </style> .skip38 { scrollbar-width: thin; }",
            ".eof[data-u=\"open { background: url('eof38",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1531-{i} {{ scroll-margin-inline: calc(var(--smi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1531-{i} {{ shape-rendering: crispEdges; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1537_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1537_1537;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap: balance) { .e\\:3[data-h=\"\u{00f1}\u{2635}\"] { padding-inline: calc(var(--pi, calc(28px + 2px)) * 1); background: url(\"e\\27 f.svg\"); } } }",
            "@container drawer27 (min-width: 312rem) { @layer skin27 { :is(.a27, .b27\\:27):where(.c27):has(> .d27) { margin-block: var(--mb, 16rem); } } }",
            "@font-face { font-family: 'U1537'; src: url('u1537.woff2') format('woff2'); unicode-range: U+0049-007F, U+2619-26FE; }",
            ".bad\\:41[title=\"</style>\" i][data-n= { scroll-margin-block: var(--smb, calc(39vh + 27px)); }",
            "/* unclosed </style> .skip39 { scrollbar-gutter: stable; }",
            ".eof[data-v=\"open { background: url('eof39",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1537-{i} {{ scroll-margin-block: calc(var(--smb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1537-{i} {{ text-rendering: optimizeLegibility; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1543_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1543_1543;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (container-type: inline-size) { .f\\:4[data-i=\"\u{00f2}\u{2636}\"] { inset-inline: calc(var(--ii, calc(29px + 3px)) * 1); background: url(\"g\\27 h.svg\"); } } }",
            "@container drawer28 (min-width: 320rem) { @layer skin28 { :is(.a28, .b28\\:28):where(.c28):has(> .d28) { inset-block: var(--ib, 17rem); } } }",
            "@font-face { font-family: 'U1543'; src: url('u1543.woff2') format('woff2'); unicode-range: U+004A-0080, U+261A-26FF; }",
            ".bad\\:42[title=\"</style>\" i][data-o= { scroll-padding-inline: var(--spi, calc(40vh + 28px)); }",
            "/* unclosed </style> .skip40 { overscroll-behavior: contain; }",
            ".eof[data-w=\"open { background: url('eof40",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1543-{i} {{ scroll-padding-inline: calc(var(--spi, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1543-{i} {{ image-rendering: pixelated; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1549_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1549_1549;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (anchor-name: --a) { .g\\:5[data-j=\"\u{00f3}\u{2637}\"] { scroll-padding-block: calc(var(--spb, calc(30px + 4px)) * 1); background: url(\"i\\27 j.svg\"); } } }",
            "@container drawer29 (min-width: 328rem) { @layer skin29 { :is(.a29, .b29\\:29):where(.c29):has(> .d29) { outline-offset: var(--oo, 18rem); } } }",
            "@font-face { font-family: 'U1549'; src: url('u1549.woff2') format('woff2'); unicode-range: U+004B-0081, U+261B-2700; }",
            ".bad\\:43[title=\"</style>\" i][data-p= { text-underline-offset: var(--tuo, calc(41vh + 29px)); }",
            "/* unclosed </style> .skip41 { touch-action: manipulation; }",
            ".eof[data-x=\"open { background: url('eof41",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1549-{i} {{ text-underline-offset: calc(var(--tuo, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1549-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1555_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1555_1555;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: slow) { @supports (view-transition-name: card) { .h\\:6[data-k=\"\u{00f4}\u{2638}\"] { text-decoration-thickness: calc(var(--tdt, calc(31px + 5px)) * 1); background: url(\"k\\27 l.svg\"); } } }",
            "@container drawer30 (min-width: 336rem) { @layer skin30 { :is(.a30, .b30\\:30):where(.c30):has(> .d30) { border-radius: var(--br, 19rem); } } }",
            "@font-face { font-family: 'U1555'; src: url('u1555.woff2') format('woff2'); unicode-range: U+004C-0082, U+261C-2701; }",
            ".bad\\:44[title=\"</style>\" i][data-q= { letter-spacing: var(--ls, calc(42vh + 30px)); }",
            "/* unclosed </style> .skip42 { user-select: none; }",
            ".eof[data-y=\"open { background: url('eof42",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1555-{i} {{ letter-spacing: calc(var(--ls, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1555-{i} {{ font-optical-sizing: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1561_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1561_1561;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (interpolation-mode: allow-keywords) { .i\\:7[data-l=\"\u{00f5}\u{2639}\"] { word-spacing: calc(var(--ws, calc(32px + 6px)) * 1); background: url(\"m\\27 n.svg\"); } } }",
            "@container drawer31 (min-width: 344rem) { @layer skin31 { :is(.a31, .b31\\:31):where(.c31):has(> .d31) { column-gap: var(--cg, 20rem); } } }",
            "@font-face { font-family: 'U1561'; src: url('u1561.woff2') format('woff2'); unicode-range: U+004D-0083, U+261D-2702; }",
            ".bad\\:45[title=\"</style>\" i][data-r= { row-gap: var(--rg, calc(43vh + 31px)); }",
            "/* unclosed </style> .skip43 { pointer-events: none; }",
            ".eof[data-z=\"open { background: url('eof43",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1561-{i} {{ row-gap: calc(var(--rg, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1561-{i} {{ font-synthesis: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1567_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1567_1567;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: high) { @supports (field-sizing: content) { .j\\:8[data-m=\"\u{00f6}\u{263a}\"] { text-indent: calc(var(--ti, calc(33px + 7px)) * 1); background: url(\"o\\27 p.svg\"); } } }",
            "@container drawer32 (min-width: 352rem) { @layer skin32 { :is(.a32, .b32\\:32):where(.c32):has(> .d32) { border-spacing: var(--bs, 21rem); } } }",
            "@font-face { font-family: 'U1567'; src: url('u1567.woff2') format('woff2'); unicode-range: U+004E-0084, U+261E-2703; }",
            ".bad\\:46[title=\"</style>\" i][data-s= { tab-size: var(--ts, calc(44vh + 32px)); }",
            "/* unclosed </style> .skip44 { resize: none; }",
            ".eof[data-a=\"open { background: url('eof44",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1567-{i} {{ tab-size: calc(var(--ts, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1567-{i} {{ font-kerning: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1573_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1573_1573;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (text-box-trim: both) { .k\\:9[data-n=\"\u{00f7}\u{263b}\"] { border-image-width: calc(var(--biw, calc(34px + 8px)) * 1); background: url(\"q\\27 r.svg\"); } } }",
            "@container drawer33 (min-width: 360rem) { @layer skin33 { :is(.a33, .b33\\:33):where(.c33):has(> .d33) { outline-width: var(--ow, 22rem); } } }",
            "@font-face { font-family: 'U1573'; src: url('u1573.woff2') format('woff2'); unicode-range: U+004F-0085, U+261F-2704; }",
            ".bad\\:47[title=\"</style>\" i][data-t= { scroll-snap-margin: var(--ssm, calc(45vh + 33px)); }",
            "/* unclosed </style> .skip45 { appearance: none; }",
            ".eof[data-b=\"open { background: url('eof45",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1573-{i} {{ scroll-snap-margin: calc(var(--ssm, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1573-{i} {{ text-emphasis: dot; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1579_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1579_1579;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (reading-flow: grid-rows) { .l\\:1[data-o=\"\u{00f8}\u{263c}\"] { border-inline-width: calc(var(--biw, calc(35px + 9px)) * 1); background: url(\"s\\27 t.svg\"); } } }",
            "@container drawer34 (min-width: 368rem) { @layer skin34 { :is(.a34, .b34\\:34):where(.c34):has(> .d34) { outline-style: var(--os, solid); } } }",
            "@font-face { font-family: 'U1579'; src: url('u1579.woff2') format('woff2'); unicode-range: U+0050-0086, U+2620-2705; }",
            ".bad\\:48[title=\"</style>\" i][data-u= { scroll-margin-top: var(--smt, calc(46vh + 34px)); }",
            "/* unclosed </style> .skip46 { isolation: isolate; }",
            ".eof[data-c=\"open { background: url('eof46",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1579-{i} {{ scroll-margin-top: calc(var(--smt, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1579-{i} {{ line-break: strict; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1585_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1585_1585;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (scroll-timeline: --s) { .m\\:2[data-p=\"\u{00f9}\u{263d}\"] { border-block-width: calc(var(--bbw, calc(36px + 10px)) * 1); background: url(\"u\\27 v.svg\"); } } }",
            "@container drawer35 (min-width: 376rem) { @layer skin35 { :is(.a35, .b35\\:35):where(.c35):has(> .d35) { outline-color: var(--oc, rebeccapurple); } } }",
            "@font-face { font-family: 'U1585'; src: url('u1585.woff2') format('woff2'); unicode-range: U+0051-0087, U+2621-2706; }",
            ".bad\\:49[title=\"</style>\" i][data-v= { scroll-margin-bottom: var(--smb, calc(47vh + 35px)); }",
            "/* unclosed </style> .skip47 { contain: content; }",
            ".eof[data-d=\"open { background: url('eof47",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1585-{i} {{ scroll-margin-bottom: calc(var(--smb, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1585-{i} {{ hyphens: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1591_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1591_1591;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (timeline-scope: --t) { .n\\:3[data-q=\"\u{00fa}\u{263e}\"] { border-inline-start-width: calc(var(--bisw, calc(37px + 11px)) * 1); background: url(\"w\\27 x.svg\"); } } }",
            "@container drawer36 (min-width: 384rem) { @layer skin36 { :is(.a36, .b36\\:36):where(.c36):has(> .d36) { accent-color: var(--ac, coral); } } }",
            "@font-face { font-family: 'U1591'; src: url('u1591.woff2') format('woff2'); unicode-range: U+0052-0088, U+2622-2707; }",
            ".bad\\:50[title=\"</style>\" i][data-w= { scroll-margin-left: var(--sml, calc(48vh + 36px)); }",
            "/* unclosed </style> .skip48 { will-change: transform; }",
            ".eof[data-e=\"open { background: url('eof48",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1591-{i} {{ scroll-margin-left: calc(var(--sml, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1591-{i} {{ text-wrap: balance; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1597_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1597_1597;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (text-wrap: stable) { .o\\:4[data-r=\"\u{00fb}\u{263f}\"] { border-block-start-width: calc(var(--bbsw, calc(38px + 12px)) * 1); background: url(\"y\\27 z.svg\"); } } }",
            "@container drawer37 (min-width: 392rem) { @layer skin37 { :is(.a37, .b37\\:37):where(.c37):has(> .d37) { caret-color: var(--cc, teal); } } }",
            "@font-face { font-family: 'U1597'; src: url('u1597.woff2') format('woff2'); unicode-range: U+0053-0089, U+2623-2708; }",
            ".bad\\:51[title=\"</style>\" i][data-x= { scroll-margin-right: var(--smr, calc(49vh + 37px)); }",
            "/* unclosed </style> .skip49 { backface-visibility: hidden; }",
            ".eof[data-f=\"open { background: url('eof49",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1597-{i} {{ scroll-margin-right: calc(var(--smr, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1597-{i} {{ writing-mode: horizontal-tb; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1603_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1603_1603;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (pointer: fine) { @supports (text-wrap: pretty) { .p\\:5[data-s=\"\u{00fc}\u{2640}\"] { border-block-end-width: calc(var(--bbew, calc(39px + 13px)) * 1); background: url(\"a\\27 b.svg\"); } } }",
            "@container drawer38 (min-width: 400rem) { @layer skin38 { :is(.a38, .b38\\:38):where(.c38):has(> .d38) { color-scheme: var(--cs, dark light); } } }",
            "@font-face { font-family: 'U1603'; src: url('u1603.woff2') format('woff2'); unicode-range: U+0054-008A, U+2624-2709; }",
            ".bad\\:52[title=\"</style>\" i][data-y= { scroll-margin-inline-start: var(--smis, calc(50vh + 38px)); }",
            "/* unclosed </style> .skip50 { mix-blend-mode: multiply; }",
            ".eof[data-g=\"open { background: url('eof50",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1603-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1603-{i} {{ text-align-last: center; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1609_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1609_1609;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (text-wrap: balance) { .q\\:6[data-t=\"\u{00fd}\u{2641}\"] { border-inline-end-width: calc(var(--biew, calc(40px + 14px)) * 1); background: url(\"c\\27 d.svg\"); } } }",
            "@container drawer39 (min-width: 408rem) { @layer skin39 { :is(.a39, .b39\\:39):where(.c39):has(> .d39) { scrollbar-color: var(--sc, auto); } } }",
            "@font-face { font-family: 'U1609'; src: url('u1609.woff2') format('woff2'); unicode-range: U+0055-008B, U+2625-270A; }",
            ".bad\\:53[title=\"</style>\" i][data-z= { scroll-margin-block-start: var(--smbs, calc(51vh + 39px)); }",
            "/* unclosed </style> .skip51 { background-blend-mode: screen; }",
            ".eof[data-h=\"open { background: url('eof51",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
			let css = if i % 6 == 0 {
                format!("{r1} .w1609-{i} {{ scroll-margin-block-start: calc(var(--smbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1609-{i} {{ text-justify: inter-word; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1615_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1615_1615;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: none) { @supports (anchor-scope: all) { .r\\:7[data-u=\"\u{00fe}\u{2642}\"] { border-start-start-radius: calc(var(--bssr, calc(41px + 15px)) * 1); background: url(\"e\\27 f.svg\"); } } }",
            "@container drawer40 (min-width: 416rem) { @layer skin40 { :is(.a40, .b40\\:40):where(.c40):has(> .d40) { scroll-behavior: var(--sb, smooth); } } }",
            "@font-face { font-family: 'U1615'; src: url('u1615.woff2') format('woff2'); unicode-range: U+0056-008C, U+2626-270B; }",
            ".bad\\:54[title=\"</style>\" i][data-a= { scroll-margin-block-end: var(--smbe, calc(52vh + 40px)); }",
            "/* unclosed </style> .skip52 { object-fit: cover; }",
            ".eof[data-i=\"open { background: url('eof52",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1615-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1615-{i} {{ text-decoration-style: wavy; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1621_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1621_1621;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (text-wrap: balance) { .q\\:9[data-v=\"\u{00df}\u{2605}\"] { border-end-end-radius: calc(var(--beer, calc(23px + 11px)) * 2); background: url(\"k\\27 m.svg\"); } } }",
            "@container card44 (min-width: 312rem) { @layer theme44 { :is(.x44, .y44\\:44):where(.z44):has(> .w44) { overscroll-behavior: var(--ob, contain); } } }",
            "@font-face { font-family: 'U1621'; src: url('u1621.woff2') format('woff2'); unicode-range: U+0041-007A, U+2600-26FF; }",
            ".bad\\:61[title=\"</style>\" i][data-b= { scroll-padding-inline-start: var(--spis, calc(34vh + 18px)); }",
            "/* unclosed </style> .skip61 { mix-blend-mode: multiply; }",
            ".eof[data-k=\"open { background: url('eof61",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1621-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1621-{i} {{ text-underline-offset: 0.25em; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1627_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1627_1627;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (container-type: inline-size) { .m\\:3[data-w=\"\u{00e9}\u{2602}\"] { inset-inline-start: calc(var(--iis, calc(19px + 7px)) * 2); background: url(\"p\\27 q.svg\"); } } }",
            "@container modal51 (min-width: 280rem) { @layer base51 { :is(.u51, .v51\\:51):where(.w51):has(> .z51) { touch-action: var(--ta, pan-y); } } }",
            "@font-face { font-family: 'U1627'; src: url('u1627.woff2') format('woff2'); unicode-range: U+0030-0039, U+2500-257F; }",
            ".bad\\:67[title=\"</style>\" i][data-c= { scroll-margin-inline-end: var(--smie, calc(29vh + 14px)); }",
            "/* unclosed </style> .skip67 { isolation: isolate; }",
            ".eof[data-m=\"open { background: url('eof67",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1627-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1627-{i} {{ text-decoration-thickness: 2px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1633_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1633_1633;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (text-box-trim: both) { .t\\:5[data-x=\"\u{00f1}\u{2615}\"] { padding-inline-end: calc(var(--pie, calc(13px + 9px)) * 2); background: url(\"s\\27 t.svg\"); } } }",
            "@container panel57 (min-width: 248rem) { @layer layout57 { :is(.k57, .l57\\:57):where(.m57):has(> .n57) { overscroll-behavior-y: var(--oby, none); } } }",
            "@font-face { font-family: 'U1633'; src: url('u1633.woff2') format('woff2'); unicode-range: U+0061-007A, U+2580-259F; }",
            ".bad\\:73[title=\"</style>\" i][data-d= { scroll-padding-block-start: var(--spbs, calc(21vh + 12px)); }",
            "/* unclosed </style> .skip73 { mix-blend-mode: screen; }",
            ".eof[data-n=\"open { background: url('eof73",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1633-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1633-{i} {{ outline-offset: 2px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1639_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1639_1639;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (scroll-snap-type: y mandatory) { .p\\:2[data-y=\"\u{00f6}\u{260e}\"] { margin-block-start: calc(var(--mbs, calc(17px + 5px)) * 2); background: url(\"r\\27 s.svg\"); } } }",
            "@container sheet63 (min-width: 216rem) { @layer core63 { :is(.f63, .g63\\:63):where(.h63):has(> .j63) { scroll-snap-align: var(--ssa, start); } } }",
            "@font-face { font-family: 'U1639'; src: url('u1639.woff2') format('woff2'); unicode-range: U+0041-005A, U+25A0-25FF; }",
            ".bad\\:79[title=\"</style>\" i][data-e= { scroll-padding-inline-end: var(--spie, calc(27vh + 16px)); }",
            "/* unclosed </style> .skip79 { backdrop-filter: blur(4px); }",
            ".eof[data-q=\"open { background: url('eof79",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1639-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1639-{i} {{ caret-color: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1645_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1645_1645;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (view-transition-name: auto) { .g\\:4[data-z=\"\u{00fc}\u{2665}\"] { margin-inline-start: calc(var(--mis, calc(21px + 6px)) * 2); background: url(\"v\\27 w.svg\"); } } }",
            "@container nav69 (min-width: 192rem) { @layer reset69 { :is(.d69, .e69\\:69):where(.f69):has(> .h69) { scroll-behavior: var(--sb, auto); } } }",
            "@font-face { font-family: 'U1645'; src: url('u1645.woff2') format('woff2'); unicode-range: U+0030-007A, U+2660-266F; }",
            ".bad\\:85[title=\"</style>\" i][data-f= { scroll-margin-block-start: var(--smbs, calc(31vh + 10px)); }",
            "/* unclosed </style> .skip85 { mix-blend-mode: darken; }",
            ".eof[data-s=\"open { background: url('eof85",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1645-{i} {{ scroll-margin-block-start: calc(var(--smbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1645-{i} {{ text-indent: 1em; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1651_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1651_1651;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: fast) { @supports (text-wrap-style: pretty) { .h\\:6[data-a=\"\u{00e4}\u{2600}\"] { padding-block-end: calc(var(--pbe, calc(15px + 8px)) * 2); background: url(\"x\\27 y.svg\"); } } }",
            "@container card75 (min-width: 176rem) { @layer skin75 { :is(.b75, .c75\\:75):where(.d75):has(> .e75) { overscroll-behavior-x: var(--obx, contain); } } }",
            "@font-face { font-family: 'U1651'; src: url('u1651.woff2') format('woff2'); unicode-range: U+0061-007A, U+2600-263F; }",
            ".bad\\:91[title=\"</style>\" i][data-g= { scroll-padding-inline-start: var(--spis, calc(23vh + 11px)); }",
            "/* unclosed </style> .skip91 { backdrop-filter: grayscale(1); }",
            ".eof[data-u=\"open { background: url('eof91",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1651-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1651-{i} {{ letter-spacing: 0.05em; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1657_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1657_1657;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap: nowrap) { .j\\:8[data-b=\"\u{00e7}\u{2601}\"] { inset-block-end: calc(var(--ibe, calc(27px + 9px)) * 2); background: url(\"y\\27 z.svg\"); } } }",
            "@container sidebar81 (min-width: 160rem) { @layer theme81 { :is(.a81, .b81\\:81):where(.c81):has(> .d81) { scroll-snap-stop: var(--sss, always); } } }",
            "@font-face { font-family: 'U1657'; src: url('u1657.woff2') format('woff2'); unicode-range: U+0041-007A, U+2640-264F; }",
            ".bad\\:97[title=\"</style>\" i][data-h= { scroll-margin-inline-start: var(--smis, calc(19vh + 13px)); }",
            "/* unclosed </style> .skip97 { object-position: center; }",
            ".eof[data-v=\"open { background: url('eof97",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1657-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1657-{i} {{ word-spacing: 0.1em; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1663_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1663_1663;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .k\\:1[data-c=\"\u{00e5}\u{2603}\"] { margin-block-end: calc(var(--mbe, calc(29px + 7px)) * 2); background: url(\"z\\27 a.svg\"); } } }",
            "@container footer87 (min-width: 144rem) { @layer utils87 { :is(.j87, .k87\\:87):where(.l87):has(> .m87) { content-visibility: var(--cv, auto); } } }",
            "@font-face { font-family: 'U1663'; src: url('u1663.woff2') format('woff2'); unicode-range: U+0030-0039, U+2650-265F; }",
            ".bad\\:103[title=\"</style>\" i][data-j= { scroll-padding-block-end: var(--spbe, calc(17vh + 15px)); }",
            "/* unclosed </style> .skip103 { mix-blend-mode: overlay; }",
            ".eof[data-w=\"open { background: url('eof103",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1663-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1663-{i} {{ line-clamp: 3; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1669_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1669_1669;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (text-wrap: balance) { .l\\:5[data-d=\"\u{00ea}\u{2606}\"] { padding-block-start: calc(var(--pbs, calc(31px + 13px)) * 2); background: url(\"a\\27 b.svg\"); } } }",
            "@container hero93 (min-width: 128rem) { @layer comp93 { :is(.n93, .p93\\:93):where(.q93):has(> .r93) { overscroll-behavior: var(--ob, none); } } }",
            "@font-face { font-family: 'U1669'; src: url('u1669.woff2') format('woff2'); unicode-range: U+0041-005A, U+2605-2615; }",
            ".bad\\:109[title=\"</style>\" i][data-k= { scroll-margin-block-end: var(--smbe, calc(15vh + 17px)); }",
            "/* unclosed </style> .skip109 { isolation: auto; }",
            ".eof[data-x=\"open { background: url('eof109",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1669-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1669-{i} {{ tab-size: 4; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1675_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1675_1675;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (anchor-name: --a) { .m\\:7[data-e=\"\u{00eb}\u{260b}\"] { inset-inline-end: calc(var(--iie, calc(33px + 11px)) * 2); background: url(\"b\\27 c.svg\"); } } }",
            "@container modal99 (min-width: 112rem) { @layer base99 { :is(.t99, .u99\\:99):where(.v99):has(> .w99) { scroll-behavior: var(--sb, smooth); } } }",
            "@font-face { font-family: 'U1675'; src: url('u1675.woff2') format('woff2'); unicode-range: U+0061-007A, U+260A-261A; }",
            ".bad\\:115[title=\"</style>\" i][data-m= { scroll-padding-inline-end: var(--spie, calc(13vh + 19px)); }",
            "/* unclosed </style> .skip115 { mix-blend-mode: lighten; }",
            ".eof[data-y=\"open { background: url('eof115",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1675-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1675-{i} {{ white-space-collapse: collapse; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1681_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1681_1681;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (text-wrap: stable) { .n\\:2[data-f=\"\u{00ec}\u{260d}\"] { margin-inline-end: calc(var(--mie, calc(37px + 12px)) * 2); background: url(\"c\\27 d.svg\"); } } }",
            "@container card105 (min-width: 96rem) { @layer layout105 { :is(.x105, .y105\\:105):where(.z105):has(> .a105) { scroll-snap-type: var(--sst, x mandatory); } } }",
            "@font-face { font-family: 'U1681'; src: url('u1681.woff2') format('woff2'); unicode-range: U+0030-0039, U+260C-261C; }",
            ".bad\\:121[title=\"</style>\" i][data-p= { scroll-margin-block-end: var(--smbe, calc(11vh + 21px)); }",
            "/* unclosed </style> .skip121 { mix-blend-mode: exclusion; }",
            ".eof[data-z=\"open { background: url('eof121",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1681-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1681-{i} {{ text-emphasis-style: dot; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1687_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1687_1687;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (orientation: landscape) { @supports (text-wrap: balance) { .p\\:4[data-g=\"\u{00ed}\u{260f}\"] { border-end-start-radius: calc(var(--besr, calc(39px + 14px)) * 2); background: url(\"d\\27 e.svg\"); } } }",
            "@container grid111 (min-width: 88rem) { @layer skin111 { :is(.b111, .c111\\:111):where(.d111):has(> .e111) { scroll-behavior: var(--sb, smooth); } } }",
            "@font-face { font-family: 'U1687'; src: url('u1687.woff2') format('woff2'); unicode-range: U+0041-005A, U+260E-261E; }",
            ".bad\\:127[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(9vh + 23px)); }",
            "/* unclosed </style> .skip127 { backdrop-filter: invert(1); }",
            ".eof[data-a=\"open { background: url('eof127",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1687-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1687-{i} {{ text-underline-position: under; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1693_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1693_1693;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (text-wrap: wrap) { .q\\:6[data-h=\"\u{00ee}\u{2611}\"] { inset-block-start: calc(var(--ibs, calc(43px + 16px)) * 2); background: url(\"f\\27 g.svg\"); } } }",
            "@container card117 (min-width: 80rem) { @layer theme117 { :is(.c117, .d117\\:117):where(.e117):has(> .f117) { touch-action: var(--ta, pan-x); } } }",
            "@font-face { font-family: 'U1693'; src: url('u1693.woff2') format('woff2'); unicode-range: U+0061-007A, U+2610-261F; }",
            ".bad\\:133[title=\"</style>\" i][data-s= { scroll-padding-inline-start: var(--spis, calc(7vh + 25px)); }",
            "/* unclosed </style> .skip133 { object-fit: contain; }",
            ".eof[data-b=\"open { background: url('eof133",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1693-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1693-{i} {{ text-decoration-style: dotted; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1699_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1699_1699;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (display-mode: standalone) { @supports (text-wrap: balance) { .r\\:8[data-j=\"\u{00ef}\u{2612}\"] { inset-inline-start: calc(var(--iis, calc(45px + 17px)) * 2); background: url(\"g\\27 h.svg\"); } } }",
            "@container nav123 (min-width: 72rem) { @layer reset123 { :is(.d123, .e123\\:123):where(.f123):has(> .g123) { scroll-snap-align: var(--ssa, center); } } }",
            "@font-face { font-family: 'U1699'; src: url('u1699.woff2') format('woff2'); unicode-range: U+0030-007A, U+2612-2622; }",
            ".bad\\:139[title=\"</style>\" i][data-t= { scroll-margin-inline-end: var(--smie, calc(5vh + 27px)); }",
            "/* unclosed </style> .skip139 { isolation: isolate; }",
            ".eof[data-c=\"open { background: url('eof139",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1699-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1699-{i} {{ outline-style: dashed; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1705_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1705_1705;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: none) { @supports (text-wrap: pretty) { .s\\:3[data-k=\"\u{00f0}\u{2614}\"] { padding-inline-start: calc(var(--pis, calc(47px + 19px)) * 2); background: url(\"h\\27 j.svg\"); } } }",
            "@container panel129 (min-width: 64rem) { @layer core129 { :is(.f129, .g129\\:129):where(.h129):has(> .j129) { overscroll-behavior-y: var(--oby, contain); } } }",
            "@font-face { font-family: 'U1705'; src: url('u1705.woff2') format('woff2'); unicode-range: U+0041-007A, U+2614-2624; }",
            ".bad\\:145[title=\"</style>\" i][data-u= { scroll-padding-block-end: var(--spbe, calc(3vh + 29px)); }",
            "/* unclosed </style> .skip145 { backdrop-filter: sepia(1); }",
            ".eof[data-d=\"open { background: url('eof145",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1705-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1705-{i} {{ caret-color: transparent; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1711_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1711_1711;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: no-preference) { @supports (text-wrap: nowrap) { .t\\:5[data-m=\"\u{00f1}\u{2616}\"] { margin-block-start: calc(var(--mbs, calc(49px + 21px)) * 2); background: url(\"j\\27 k.svg\"); } } }",
            "@container sheet135 (min-width: 56rem) { @layer utils135 { :is(.k135, .l135\\:135):where(.m135):has(> .n135) { overscroll-behavior-x: var(--obx, auto); } } }",
            "@font-face { font-family: 'U1711'; src: url('u1711.woff2') format('woff2'); unicode-range: U+0061-007A, U+2616-2626; }",
            ".bad\\:151[title=\"</style>\" i][data-v= { scroll-margin-block-start: var(--smbs, calc(2vh + 31px)); }",
            "/* unclosed </style> .skip151 { mix-blend-mode: hard-light; }",
            ".eof[data-e=\"open { background: url('eof151",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1711-{i} {{ scroll-margin-block-start: calc(var(--smbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1711-{i} {{ tab-size: 2; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1717_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1717_1717;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: no-preference) { @supports (text-wrap: wrap) { .u\\:9[data-n=\"\u{00f2}\u{2618}\"] { border-start-end-radius: calc(var(--bser, calc(51px + 23px)) * 2); background: url(\"k\\27 m.svg\"); } } }",
            "@container hero141 (min-width: 48rem) { @layer skin141 { :is(.a141, .b141\\:141):where(.c141):has(> .d141) { content-visibility: var(--cv, visible); } } }",
            "@font-face { font-family: 'U1717'; src: url('u1717.woff2') format('woff2'); unicode-range: U+0030-0039, U+2618-2628; }",
            ".bad\\:157[title=\"</style>\" i][data-w= { scroll-padding-inline-end: var(--spie, calc(4vh + 33px)); }",
            "/* unclosed </style> .skip157 { mix-blend-mode: soft-light; }",
            ".eof[data-f=\"open { background: url('eof157",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1717-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1717-{i} {{ text-decoration-thickness: 1px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1723_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1723_1723;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (scroll-snap-align: start) { .v\\:10[data-n=\"\u{00f3}\u{2619}\"] { border-end-start-radius: calc(var(--besr, calc(53px + 29px)) * 2); background: url(\"n\\28 p.svg\"); } } }",
            "@container hero147 (min-width: 50rem) { @layer skin147 { :is(.a147, .b147\\:147):where(.c147):has(> .d147) { overscroll-behavior-block: var(--obb, contain); } } }",
            "@font-face { font-family: 'U1723'; src: url('u1723.woff2') format('woff2'); unicode-range: U+0040-0049, U+2619-2629; }",
            ".bad\\:163[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(5vh + 37px)); }",
            "/* unclosed </style> .skip163 { mix-blend-mode: hard-light; }",
            ".eof[data-f=\"open { background: url('eof163",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1723-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1723-{i} {{ text-underline-offset: 2px; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1729_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1729_1729;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (text-align: start) { .w\\:11[data-n=\"\u{00f4}\u{261a}\"] { border-end-end-radius: calc(var(--beer, calc(59px + 31px)) * 2); background: url(\"q\\29 r.svg\"); } } }",
            "@container hero153 (min-width: 52rem) { @layer skin153 { :is(.a153, .b153\\:153):where(.c153):has(> .d153) { overscroll-behavior-inline: var(--obi, auto); } } }",
            "@font-face { font-family: 'U1729'; src: url('u1729.woff2') format('woff2'); unicode-range: U+0050-0059, U+261A-262A; }",
            ".bad\\:169[title=\"</style>\" i][data-w= { scroll-padding-block-start: var(--spbs, calc(6vh + 41px)); }",
            "/* unclosed </style> .skip169 { mix-blend-mode: exclusion; }",
            ".eof[data-f=\"open { background: url('eof169",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1729-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1729-{i} {{ tab-size: 4; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1735_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1735_1735;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (text-wrap: pretty) { .x\\:12[data-n=\"\u{00f5}\u{261b}\"] { border-start-start-radius: calc(var(--bssr, calc(61px + 37px)) * 2); background: url(\"t\\30 u.svg\"); } } }",
            "@container hero159 (min-width: 54rem) { @layer skin159 { :is(.a159, .b159\\:159):where(.c159):has(> .d159) { scroll-snap-type: var(--sst, y mandatory); } } }",
            "@font-face { font-family: 'U1735'; src: url('u1735.woff2') format('woff2'); unicode-range: U+0060-0069, U+261B-262B; }",
            ".bad\\:175[title=\"</style>\" i][data-w= { scroll-padding-block-end: var(--spbe, calc(7vh + 43px)); }",
            "/* unclosed </style> .skip175 { mix-blend-mode: color-dodge; }",
            ".eof[data-f=\"open { background: url('eof175",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1735-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1735-{i} {{ line-break: strict; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1741_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1741_1741;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (text-wrap: balance) { .y\\:13[data-n=\"\u{00f6}\u{261c}\"] { border-inline-start-width: calc(var(--bisw, calc(67px + 41px)) * 2); background: url(\"v\\31 w.svg\"); } } }",
            "@container hero165 (min-width: 56rem) { @layer skin165 { :is(.a165, .b165\\:165):where(.c165):has(> .d165) { scroll-snap-stop: var(--sss, always); } } }",
            "@font-face { font-family: 'U1741'; src: url('u1741.woff2') format('woff2'); unicode-range: U+0070-0079, U+261C-262C; }",
            ".bad\\:181[title=\"</style>\" i][data-w= { scroll-margin-block-end: var(--smbe, calc(8vh + 47px)); }",
            "/* unclosed </style> .skip181 { mix-blend-mode: color-burn; }",
            ".eof[data-f=\"open { background: url('eof181",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1741-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1741-{i} {{ word-break: keep-all; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1747_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1747_1747;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (text-wrap: nowrap) { .z\\:14[data-n=\"\u{00f7}\u{261d}\"] { border-inline-end-width: calc(var(--biew, calc(71px + 43px)) * 2); background: url(\"x\\32 y.svg\"); } } }",
            "@container hero171 (min-width: 58rem) { @layer skin171 { :is(.a171, .b171\\:171):where(.c171):has(> .d171) { scroll-padding-inline-start: var(--spis, 1rem); } } }",
            "@font-face { font-family: 'U1747'; src: url('u1747.woff2') format('woff2'); unicode-range: U+0080-0089, U+261D-262D; }",
            ".bad\\:187[title=\"</style>\" i][data-w= { scroll-margin-block-start: var(--smbs, calc(9vh + 53px)); }",
            "/* unclosed </style> .skip187 { mix-blend-mode: darken; }",
            ".eof[data-f=\"open { background: url('eof187",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1747-{i} {{ scroll-margin-block-start: calc(var(--smbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1747-{i} {{ hyphens: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1753_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1753_1753;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (text-wrap: stable) { .a\\:15[data-n=\"\u{00f8}\u{261e}\"] { border-block-start-width: calc(var(--bbsw, calc(73px + 47px)) * 2); background: url(\"y\\33 z.svg\"); } } }",
            "@container hero177 (min-width: 60rem) { @layer skin177 { :is(.a177, .b177\\:177):where(.c177):has(> .d177) { scroll-padding-inline-end: var(--spie, 2rem); } } }",
            "@font-face { font-family: 'U1753'; src: url('u1753.woff2') format('woff2'); unicode-range: U+0090-0099, U+261E-262E; }",
            ".bad\\:193[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(10vh + 59px)); }",
            "/* unclosed </style> .skip193 { mix-blend-mode: lighten; }",
            ".eof[data-f=\"open { background: url('eof193",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1753-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1753-{i} {{ overflow-wrap: anywhere; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1759_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1759_1759;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: no-preference) { @supports (container-type: inline-size) { .b\\:16[data-n=\"\u{00f9}\u{261f}\"] { border-block-end-width: calc(var(--bbew, calc(79px + 53px)) * 2); background: url(\"z\\34 a.svg\"); } } }",
            "@container hero183 (min-width: 62rem) { @layer skin183 { :is(.a183, .b183\\:183):where(.c183):has(> .d183) { scroll-padding-block-start: var(--spbs, 3rem); } } }",
            "@font-face { font-family: 'U1759'; src: url('u1759.woff2') format('woff2'); unicode-range: U+00A0-00A9, U+261F-262F; }",
            ".bad\\:199[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(11vh + 61px)); }",
            "/* unclosed </style> .skip199 { mix-blend-mode: screen; }",
            ".eof[data-f=\"open { background: url('eof199",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1759-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1759-{i} {{ text-justify: inter-word; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1765_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1765_1765;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (container-name: card) { .c\\:17[data-n=\"\u{00fa}\u{2620}\"] { border-start-start-radius: calc(var(--bssr, calc(83px + 59px)) * 2); background: url(\"a\\35 b.svg\"); } } }",
            "@container hero189 (min-width: 64rem) { @layer skin189 { :is(.a189, .b189\\:189):where(.c189):has(> .d189) { scroll-padding-block-end: var(--spbe, 4rem); } } }",
            "@font-face { font-family: 'U1765'; src: url('u1765.woff2') format('woff2'); unicode-range: U+00B0-00B9, U+2620-2630; }",
            ".bad\\:205[title=\"</style>\" i][data-w= { scroll-margin-block-end: var(--smbe, calc(12vh + 67px)); }",
            "/* unclosed </style> .skip205 { mix-blend-mode: overlay; }",
            ".eof[data-f=\"open { background: url('eof205",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1765-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1765-{i} {{ text-emphasis-position: over right; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1771_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1771_1771;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: less) { @supports (container-type: size) { .d\\:18[data-n=\"\u{00fb}\u{2621}\"] { border-start-end-radius: calc(var(--bser, calc(89px + 61px)) * 2); background: url(\"b\\36 c.svg\"); } } }",
            "@container hero195 (min-width: 66rem) { @layer skin195 { :is(.a195, .b195\\:195):where(.c195):has(> .d195) { scroll-margin-block-start: var(--smbs, 5rem); } } }",
            "@font-face { font-family: 'U1771'; src: url('u1771.woff2') format('woff2'); unicode-range: U+00C0-00C9, U+2621-2631; }",
            ".bad\\:211[title=\"</style>\" i][data-w= { scroll-padding-inline-start: var(--spis, calc(13vh + 71px)); }",
            "/* unclosed </style> .skip211 { mix-blend-mode: multiply; }",
            ".eof[data-f=\"open { background: url('eof211",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1771-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1771-{i} {{ text-decoration-skip-ink: all; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1777_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1777_1777;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (scroll-snap-stop: always) { .e\\:19[data-n=\"\u{00fc}\u{2622}\"] { border-end-start-radius: calc(var(--besr, calc(97px + 67px)) * 2); background: url(\"c\\37 d.svg\"); } } }",
            "@container hero201 (min-width: 68rem) { @layer skin201 { :is(.a201, .b201\\:201):where(.c201):has(> .d201) { scroll-padding-inline-end: var(--spie, 6rem); } } }",
            "@font-face { font-family: 'U1777'; src: url('u1777.woff2') format('woff2'); unicode-range: U+00D0-00D9, U+2622-2632; }",
            ".bad\\:217[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(14vh + 73px)); }",
            "/* unclosed </style> .skip217 { mix-blend-mode: exclusion; }",
            ".eof[data-f=\"open { background: url('eof217",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1777-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1777-{i} {{ text-decoration-style: wavy; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1783_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1783_1783;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: no-preference) { @supports (scroll-snap-align: center) { .f\\:20[data-n=\"\u{00fd}\u{2623}\"] { border-end-end-radius: calc(var(--beer, calc(101px + 71px)) * 2); background: url(\"d\\38 e.svg\"); } } }",
            "@container hero207 (min-width: 70rem) { @layer skin207 { :is(.a207, .b207\\:207):where(.c207):has(> .d207) { scroll-margin-inline-start: var(--smis, 7rem); } } }",
            "@font-face { font-family: 'U1783'; src: url('u1783.woff2') format('woff2'); unicode-range: U+00E0-00E9, U+2623-2633; }",
            ".bad\\:223[title=\"</style>\" i][data-w= { scroll-padding-block-end: var(--spbe, calc(15vh + 79px)); }",
            "/* unclosed </style> .skip223 { mix-blend-mode: hard-light; }",
            ".eof[data-f=\"open { background: url('eof223",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1783-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1783-{i} {{ text-underline-position: under; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1789_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1789_1789;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (scroll-snap-type: x mandatory) { .g\\:21[data-n=\"\u{00fe}\u{2624}\"] { border-inline-start-color: currentcolor; background: url(\"e\\39 f.svg\"); padding-inline-start: calc(var(--pis, calc(103px + 73px)) * 2); } } }",
            "@container hero213 (min-width: 72rem) { @layer skin213 { :is(.a213, .b213\\:213):where(.c213):has(> .d213) { scroll-margin-inline-end: var(--smie, 8rem); } } }",
            "@font-face { font-family: 'U1789'; src: url('u1789.woff2') format('woff2'); unicode-range: U+00F0-00F9, U+2624-2634; }",
            ".bad\\:229[title=\"</style>\" i][data-w= { scroll-padding-block-start: var(--spbs, calc(16vh + 83px)); }",
            "/* unclosed </style> .skip229 { mix-blend-mode: soft-light; }",
            ".eof[data-f=\"open { background: url('eof229",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1789-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1789-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1795_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1795_1795;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: no-preference) { @supports (text-wrap: balance) { .h\\:22[data-n=\"\u{00ff}\u{2625}\"] { border-inline-end-color: currentcolor; background: url(\"f\\40 g.svg\"); padding-inline-end: calc(var(--pie, calc(107px + 79px)) * 2); } } }",
            "@container hero219 (min-width: 74rem) { @layer skin219 { :is(.a219, .b219\\:219):where(.c219):has(> .d219) { scroll-padding-inline-start: var(--spis, 9rem); } } }",
            "@font-face { font-family: 'U1795'; src: url('u1795.woff2') format('woff2'); unicode-range: U+0020-002F, U+2625-2635; }",
            ".bad\\:235[title=\"</style>\" i][data-w= { scroll-margin-block-end: var(--smbe, calc(17vh + 89px)); }",
            "/* unclosed </style> .skip235 { mix-blend-mode: color-dodge; }",
            ".eof[data-f=\"open { background: url('eof235",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1795-{i} {{ scroll-margin-block-end: calc(var(--smbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1795-{i} {{ font-optical-sizing: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1801_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1801_1801;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: standard) { @supports (text-wrap: pretty) { .j\\:23[data-n=\"\u{00e0}\u{2626}\"] { border-block-start-color: currentcolor; background: url(\"g\\41 h.svg\"); padding-block-start: calc(var(--pbs, calc(109px + 83px)) * 2); } } }",
            "@container hero225 (min-width: 76rem) { @layer skin225 { :is(.a225, .b225\\:225):where(.c225):has(> .d225) { scroll-padding-inline-end: var(--spie, 10rem); } } }",
            "@font-face { font-family: 'U1801'; src: url('u1801.woff2') format('woff2'); unicode-range: U+0030-003F, U+2626-2636; }",
            ".bad\\:241[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(18vh + 97px)); }",
            "/* unclosed </style> .skip241 { mix-blend-mode: color-burn; }",
            ".eof[data-f=\"open { background: url('eof241",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1801-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1801-{i} {{ font-stretch: condensed; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1807_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1807_1807;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: none) { @supports (text-wrap: stable) { .k\\:24[data-n=\"\u{00e1}\u{2627}\"] { border-block-end-color: currentcolor; background: url(\"h\\42 j.svg\"); padding-block-end: calc(var(--pbe, calc(113px + 89px)) * 2); } } }",
            "@container hero231 (min-width: 78rem) { @layer skin231 { :is(.a231, .b231\\:231):where(.c231):has(> .d231) { scroll-padding-block-start: var(--spbs, 11rem); } } }",
            "@font-face { font-family: 'U1807'; src: url('u1807.woff2') format('woff2'); unicode-range: U+0040-004F, U+2627-2637; }",
            ".bad\\:247[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(19vh + 101px)); }",
            "/* unclosed </style> .skip247 { mix-blend-mode: darken; }",
            ".eof[data-f=\"open { background: url('eof247",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1807-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1807-{i} {{ font-kerning: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1813_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1813_1813;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (text-wrap: wrap) { .l\\:25[data-n=\"\u{00e2}\u{2628}\"] { border-start-start-radius: calc(var(--bssr, calc(127px + 97px)) * 2); background: url(\"j\\43 k.svg\"); margin-inline-start: calc(var(--mis, 4px) * 2); } } }",
            "@container hero237 (min-width: 80rem) { @layer skin237 { :is(.a237, .b237\\:237):where(.c237):has(> .d237) { scroll-padding-block-end: var(--spbe, 12rem); } } }",
            "@font-face { font-family: 'U1813'; src: url('u1813.woff2') format('woff2'); unicode-range: U+0050-005F, U+2628-2638; }",
            ".bad\\:253[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(20vh + 103px)); }",
            "/* unclosed </style> .skip253 { mix-blend-mode: lighten; }",
            ".eof[data-f=\"open { background: url('eof253",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1813-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1813-{i} {{ font-variant-ligatures: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1819_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1819_1819;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (text-wrap: balance) { .m\\:26[data-n=\"\u{00e3}\u{2629}\"] { border-start-end-radius: calc(var(--bser, calc(131px + 101px)) * 2); background: url(\"k\\44 m.svg\"); margin-inline-end: calc(var(--mie, 6px) * 2); } } }",
            "@container hero243 (min-width: 82rem) { @layer skin243 { :is(.a243, .b243\\:243):where(.c243):has(> .d243) { scroll-padding-block-start: var(--spbs, 13rem); } } }",
            "@font-face { font-family: 'U1819'; src: url('u1819.woff2') format('woff2'); unicode-range: U+0060-006F, U+2629-2639; }",
            ".bad\\:259[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(21vh + 107px)); }",
            "/* unclosed </style> .skip259 { mix-blend-mode: screen; }",
            ".eof[data-f=\"open { background: url('eof259",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1819-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1819-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1825_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1825_1825;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (text-wrap: pretty) { .n\\:27[data-n=\"\u{00e4}\u{262a}\"] { border-end-start-radius: calc(var(--besr, calc(137px + 103px)) * 2); background: url(\"m\\45 n.svg\"); padding-block-start: calc(var(--pbs, 8px) * 2); } } }",
            "@container hero249 (min-width: 84rem) { @layer skin249 { :is(.a249, .b249\\:249):where(.c249):has(> .d249) { scroll-padding-block-end: var(--spbe, 14rem); } } }",
            "@font-face { font-family: 'U1825'; src: url('u1825.woff2') format('woff2'); unicode-range: U+0070-007F, U+262A-263A; }",
            ".bad\\:265[title=\"</style>\" i][data-w= { scroll-margin-block-start: var(--smbs, calc(22vh + 109px)); }",
            "/* unclosed </style> .skip265 { mix-blend-mode: overlay; }",
            ".eof[data-f=\"open { background: url('eof265",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1825-{i} {{ scroll-margin-block-start: calc(var(--smbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1825-{i} {{ font-variant-east-asian: full-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1831_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1831_1831;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap: nowrap) { .p\\:28[data-n=\"\u{00e5}\u{262b}\"] { border-end-end-radius: calc(var(--beer, calc(139px + 107px)) * 2); background: url(\"n\\46 p.svg\"); padding-block-end: calc(var(--pbe, 10px) * 2); } } }",
            "@container hero255 (min-width: 86rem) { @layer skin255 { :is(.a255, .b255\\:255):where(.c255):has(> .d255) { scroll-margin-block-end: var(--smbe, 15rem); } } }",
            "@font-face { font-family: 'U1831'; src: url('u1831.woff2') format('woff2'); unicode-range: U+0080-008F, U+262B-263B; }",
            ".bad\\:271[title=\"</style>\" i][data-w= { scroll-padding-inline-start: var(--spis, calc(23vh + 113px)); }",
            "/* unclosed </style> .skip271 { mix-blend-mode: multiply; }",
            ".eof[data-f=\"open { background: url('eof271",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1831-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1831-{i} {{ font-variant-alternates: historical-forms; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1837_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1837_1837;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (text-wrap: stable) { .q\\:29[data-n=\"\u{00e6}\u{262c}\"] { border-inline-start-width: calc(var(--bisw, calc(149px + 109px)) * 2); background: url(\"p\\47 q.svg\"); padding-inline-start: calc(var(--pis, 12px) * 2); } } }",
            "@container hero261 (min-width: 88rem) { @layer skin261 { :is(.a261, .b261\\:261):where(.c261):has(> .d261) { scroll-margin-block-start: var(--smbs, 16rem); } } }",
            "@font-face { font-family: 'U1837'; src: url('u1837.woff2') format('woff2'); unicode-range: U+0090-009F, U+262C-263C; }",
            ".bad\\:277[title=\"</style>\" i][data-w= { scroll-padding-inline-end: var(--spie, calc(24vh + 127px)); }",
            "/* unclosed </style> .skip277 { mix-blend-mode: exclusion; }",
            ".eof[data-f=\"open { background: url('eof277",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1837-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1837-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1843_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1843_1843;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: less) { @supports (text-wrap: balance) { .r\\:30[data-n=\"\u{00e7}\u{262d}\"] { border-inline-end-width: calc(var(--biew, calc(151px + 113px)) * 2); background: url(\"q\\48 r.svg\"); padding-inline-end: calc(var(--pie, 14px) * 2); } } }",
            "@container hero267 (min-width: 90rem) { @layer skin267 { :is(.a267, .b267\\:267):where(.c267):has(> .d267) { scroll-margin-inline-start: var(--smis, 17rem); } } }",
            "@font-face { font-family: 'U1843'; src: url('u1843.woff2') format('woff2'); unicode-range: U+00A0-00AF, U+262D-263D; }",
            ".bad\\:283[title=\"</style>\" i][data-w= { scroll-padding-block-start: var(--spbs, calc(25vh + 131px)); }",
            "/* unclosed </style> .skip283 { mix-blend-mode: hard-light; }",
            ".eof[data-f=\"open { background: url('eof283",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1843-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1843-{i} {{ font-variant-numeric: oldstyle-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1849_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1849_1849;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (text-wrap: wrap) { .s\\:31[data-n=\"\u{00e8}\u{262e}\"] { border-block-start-width: calc(var(--bbsw, calc(157px + 119px)) * 2); background: url(\"r\\49 s.svg\"); margin-block-start: calc(var(--mbs, 16px) * 2); } } }",
            "@container hero273 (min-width: 92rem) { @layer skin273 { :is(.a273, .b273\\:273):where(.c273):has(> .d273) { scroll-margin-inline-end: var(--smie, 18rem); } } }",
            "@font-face { font-family: 'U1849'; src: url('u1849.woff2') format('woff2'); unicode-range: U+00B0-00BF, U+262E-263E; }",
            ".bad\\:289[title=\"</style>\" i][data-w= { scroll-padding-block-end: var(--spbe, calc(26vh + 137px)); }",
            "/* unclosed </style> .skip289 { mix-blend-mode: soft-light; }",
            ".eof[data-f=\"open { background: url('eof289",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1849-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1849-{i} {{ font-variant-emoji: text; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1855_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1855_1855;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: none) { @supports (text-wrap: pretty) { .t\\:32[data-n=\"\u{00e9}\u{262f}\"] { border-block-end-width: calc(var(--bbew, calc(163px + 127px)) * 2); background: url(\"s\\50 t.svg\"); margin-block-end: calc(var(--mbe, 18px) * 2); } } }",
            "@container hero279 (min-width: 94rem) { @layer skin279 { :is(.a279, .b279\\:279):where(.c279):has(> .d279) { scroll-padding-block-start: var(--spbs, 19rem); } } }",
            "@font-face { font-family: 'U1855'; src: url('u1855.woff2') format('woff2'); unicode-range: U+00C0-00CF, U+262F-263F; }",
            ".bad\\:295[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(27vh + 139px)); }",
            "/* unclosed </style> .skip295 { mix-blend-mode: color-dodge; }",
            ".eof[data-f=\"open { background: url('eof295",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1855-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1855-{i} {{ font-synthesis-weight: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1861_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1861_1861;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: no-preference) { @supports (text-wrap: stable) { .u\\:33[data-n=\"\u{00ea}\u{2630}\"] { border-start-start-radius: calc(var(--bssr, calc(167px + 131px)) * 2); background: url(\"t\\51 u.svg\"); padding-inline-start: calc(var(--pis, 20px) * 2); } } }",
            "@container hero285 (min-width: 96rem) { @layer skin285 { :is(.a285, .b285\\:285):where(.c285):has(> .d285) { scroll-padding-block-end: var(--spbe, 20rem); } } }",
            "@font-face { font-family: 'U1861'; src: url('u1861.woff2') format('woff2'); unicode-range: U+00D0-00DF, U+2630-2640; }",
            ".bad\\:301[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(28vh + 149px)); }",
            "/* unclosed </style> .skip301 { mix-blend-mode: color-burn; }",
            ".eof[data-f=\"open { background: url('eof301",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1861-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1861-{i} {{ font-synthesis-style: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1867_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1867_1867;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (text-wrap: nowrap) { .v\\:34[data-n=\"\u{00eb}\u{2631}\"] { border-start-end-radius: calc(var(--bser, calc(173px + 137px)) * 2); background: url(\"u\\52 v.svg\"); padding-inline-end: calc(var(--pie, 22px) * 2); } } }",
            "@container hero291 (min-width: 98rem) { @layer skin291 { :is(.a291, .b291\\:291):where(.c291):has(> .d291) { scroll-margin-block-end: var(--smbe, 21rem); } } }",
            "@font-face { font-family: 'U1867'; src: url('u1867.woff2') format('woff2'); unicode-range: U+00E0-00EF, U+2631-2641; }",
            ".bad\\:307[title=\"</style>\" i][data-w= { scroll-padding-inline-start: var(--spis, calc(29vh + 151px)); }",
            "/* unclosed </style> .skip307 { mix-blend-mode: darken; }",
            ".eof[data-f=\"open { background: url('eof307",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1867-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1867-{i} {{ font-synthesis-small-caps: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1873_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1873_1873;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: no-preference) { @supports (text-wrap: balance) { .w\\:35[data-n=\"\u{00ec}\u{2632}\"] { border-end-start-radius: calc(var(--besr, calc(179px + 139px)) * 2); background: url(\"v\\53 w.svg\"); padding-block-start: calc(var(--pbs, 24px) * 2); } } }",
            "@container hero297 (min-width: 100rem) { @layer skin297 { :is(.a297, .b297\\:297):where(.c297):has(> .d297) { scroll-margin-block-start: var(--smbs, 22rem); } } }",
            "@font-face { font-family: 'U1873'; src: url('u1873.woff2') format('woff2'); unicode-range: U+00F0-00FF, U+2632-2642; }",
            ".bad\\:313[title=\"</style>\" i][data-w= { scroll-padding-inline-end: var(--spie, calc(30vh + 157px)); }",
            "/* unclosed </style> .skip313 { mix-blend-mode: lighten; }",
            ".eof[data-f=\"open { background: url('eof313",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1873-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1873-{i} {{ font-synthesis-position: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1879_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1879_1879;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (text-wrap: pretty) { .x\\:36[data-n=\"\u{00ed}\u{2633}\"] { border-end-end-radius: calc(var(--beer, calc(181px + 149px)) * 2); background: url(\"w\\54 x.svg\"); padding-block-end: calc(var(--pbe, 26px) * 2); } } }",
            "@container hero303 (min-width: 102rem) { @layer skin303 { :is(.a303, .b303\\:303):where(.c303):has(> .d303) { scroll-padding-block-start: var(--spbs, 23rem); } } }",
            "@font-face { font-family: 'U1879'; src: url('u1879.woff2') format('woff2'); unicode-range: U+0030-003F, U+2633-2643; }",
            ".bad\\:319[title=\"</style>\" i][data-w= { scroll-margin-inline-start: var(--smis, calc(31vh + 163px)); }",
            "/* unclosed </style> .skip319 { mix-blend-mode: exclusion; }",
            ".eof[data-f=\"open { background: url('eof319",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1879-{i} {{ scroll-margin-inline-start: calc(var(--smis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1879-{i} {{ font-palette: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1885_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1885_1885;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: none) { @supports (text-wrap: stable) { .y\\:37[data-n=\"\u{00ee}\u{2634}\"] { border-inline-start-color: currentcolor; background: url(\"x\\55 y.svg\"); padding-inline-start: calc(var(--pis, calc(191px + 151px)) * 2); } } }",
            "@container hero309 (min-width: 104rem) { @layer skin309 { :is(.a309, .b309\\:309):where(.c309):has(> .d309) { scroll-padding-inline-end: var(--spie, 24rem); } } }",
            "@font-face { font-family: 'U1885'; src: url('u1885.woff2') format('woff2'); unicode-range: U+0040-004F, U+2634-2644; }",
            ".bad\\:325[title=\"</style>\" i][data-w= { scroll-margin-inline-end: var(--smie, calc(32vh + 167px)); }",
            "/* unclosed </style> .skip325 { mix-blend-mode: screen; }",
            ".eof[data-f=\"open { background: url('eof325",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1885-{i} {{ scroll-margin-inline-end: calc(var(--smie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1885-{i} {{ font-variation-settings: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1891_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1891_1891;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (display-mode: fullscreen) { @supports (text-wrap: balance) { .z\\:38[data-n=\"\u{00ef}\u{2635}\"] { border-inline-end-color: currentcolor; background: url(\"y\\56 z.svg\"); padding-inline-end: calc(var(--pie, calc(193px + 157px)) * 2); } } }",
            "@container hero315 (min-width: 106rem) { @layer skin315 { :is(.a315, .b315\\:315):where(.c315):has(> .d315) { scroll-margin-block-end: var(--smbe, 25rem); } } }",
            "@font-face { font-family: 'U1891'; src: url('u1891.woff2') format('woff2'); unicode-range: U+0050-005F, U+2635-2645; }",
            ".bad\\:331[title=\"</style>\" i][data-w= { scroll-padding-block-end: var(--spbe, calc(33vh + 173px)); }",
            "/* unclosed </style> .skip331 { mix-blend-mode: overlay; }",
            ".eof[data-f=\"open { background: url('eof331",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1891-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1891-{i} {{ font-feature-settings: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1897_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1897_1897;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-box-trim: both) { .z\\:39[data-p=\"\u{00f0}\u{2636}\"] { border-block-start-color: currentcolor; background: url(\"y\\57 z.svg\"); padding-block-start: calc(var(--pbs, calc(197px + 163px)) * 2); } } }",
            "@container hero316 (min-width: 108rem) { @layer skin316 { :is(.a316, .b316\\:316):where(.c316):has(> .d316) { scroll-margin-inline-start: var(--smis, 26rem); } } }",
            "@font-face { font-family: 'U1897'; src: url('u1897.woff2') format('woff2'); unicode-range: U+0060-006F, U+2636-2646; }",
            ".bad\\:332[title=\"</style>\" i][data-x= { scroll-padding-inline-start: var(--spis, calc(34vh + 179px)); }",
            "/* unclosed </style> .skip332 { mix-blend-mode: screen; }",
            ".eof[data-g=\"open { background: url('eof332",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1897-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1897-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1903_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1903_1903;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (anchor-name: --a) { .z\\:40[data-q=\"\u{00f1}\u{2637}\"] { border-block-end-color: currentcolor; background: url(\"y\\58 z.svg\"); padding-block-end: calc(var(--pbe, calc(199px + 167px)) * 2); } } }",
            "@container hero317 (min-width: 110rem) { @layer skin317 { :is(.a317, .b317\\:317):where(.c317):has(> .d317) { scroll-margin-inline-end: var(--smie, 27rem); } } }",
            "@font-face { font-family: 'U1903'; src: url('u1903.woff2') format('woff2'); unicode-range: U+0070-007F, U+2637-2647; }",
            ".bad\\:333[title=\"</style>\" i][data-y= { scroll-padding-inline-end: var(--spie, calc(35vh + 181px)); }",
            "/* unclosed </style> .skip333 { mix-blend-mode: darken; }",
            ".eof[data-h=\"open { background: url('eof333",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1903-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1903-{i} {{ font-optical-sizing: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1909_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1909_1909;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (scroll-snap-type: y mandatory) { .z\\:41[data-r=\"\u{00f2}\u{2638}\"] { border-inline-start-color: currentcolor; background: url(\"y\\59 z.svg\"); padding-inline-start: calc(var(--pis, calc(211px + 173px)) * 2); } } }",
            "@container hero318 (min-width: 112rem) { @layer skin318 { :is(.a318, .b318\\:318):where(.c318):has(> .d318) { scroll-margin-block-start: var(--smbs, 28rem); } } }",
            "@font-face { font-family: 'U1909'; src: url('u1909.woff2') format('woff2'); unicode-range: U+0080-008F, U+2638-2648; }",
            ".bad\\:334[title=\"</style>\" i][data-z= { scroll-padding-block-start: var(--spbs, calc(36vh + 191px)); }",
            "/* unclosed </style> .skip334 { mix-blend-mode: lighten; }",
            ".eof[data-j=\"open { background: url('eof334",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1909-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1909-{i} {{ font-synthesis: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1915_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1915_1915;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (color-mix(in oklch, red, blue)) { .z\\:42[data-s=\"\u{00f3}\u{2639}\"] { outline-color: currentcolor; background: url(\"y\\5a z.svg\"); margin-inline-start: calc(var(--mis, calc(223px + 179px)) * 2); } } }",
            "@container hero319 (min-width: 114rem) { @layer skin319 { :is(.a319, .b319\\:319):where(.c319):has(> .d319) { scroll-margin-block-end: var(--smbe, 29rem); } } }",
            "@font-face { font-family: 'U1915'; src: url('u1915.woff2') format('woff2'); unicode-range: U+0090-009F, U+2639-2649; }",
            ".bad\\:335[title=\"</style>\" i][data-a= { scroll-padding-block-end: var(--spbe, calc(37vh + 193px)); }",
            "/* unclosed </style> .skip335 { mix-blend-mode: color-dodge; }",
            ".eof[data-k=\"open { background: url('eof335",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1915-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1915-{i} {{ font-variant-ligatures: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1921_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1921_1921;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: slow) { @supports (container-type: inline-size) { .z\\:43[data-t=\"\u{00f4}\u{263a}\"] { caret-color: currentcolor; background: url(\"y\\5b z.svg\"); margin-inline-end: calc(var(--mie, calc(227px + 181px)) * 2); } } }",
            "@container hero320 (min-width: 116rem) { @layer skin320 { :is(.a320, .b320\\:320):where(.c320):has(> .d320) { scroll-margin-inline-start: var(--smis, 30rem); } } }",
            "@font-face { font-family: 'U1921'; src: url('u1921.woff2') format('woff2'); unicode-range: U+00A0-00AF, U+263A-264A; }",
            ".bad\\:336[title=\"</style>\" i][data-b= { scroll-padding-inline-start: var(--spis, calc(38vh + 197px)); }",
            "/* unclosed </style> .skip336 { mix-blend-mode: color-burn; }",
            ".eof[data-m=\"open { background: url('eof336",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1921-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1921-{i} {{ font-kerning: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1927_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1927_1927;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (aspect-ratio: 16 / 9) { .z\\:44[data-u=\"\u{00f5}\u{263b}\"] { accent-color: currentcolor; background: url(\"y\\5c z.svg\"); margin-block-start: calc(var(--mbs, calc(229px + 191px)) * 2); } } }",
            "@container hero321 (min-width: 118rem) { @layer skin321 { :is(.a321, .b321\\:321):where(.c321):has(> .d321) { scroll-margin-inline-end: var(--smie, 31rem); } } }",
            "@font-face { font-family: 'U1927'; src: url('u1927.woff2') format('woff2'); unicode-range: U+00B0-00BF, U+263B-264B; }",
            ".bad\\:337[title=\"</style>\" i][data-c= { scroll-padding-inline-end: var(--spie, calc(39vh + 199px)); }",
            "/* unclosed </style> .skip337 { mix-blend-mode: hard-light; }",
            ".eof[data-n=\"open { background: url('eof337",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1927-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1927-{i} {{ font-stretch: condensed; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1933_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1933_1933;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (overscroll-behavior: contain) { .z\\:45[data-v=\"\u{00f6}\u{263c}\"] { column-rule-color: currentcolor; background: url(\"y\\5d z.svg\"); margin-block-end: calc(var(--mbe, calc(233px + 193px)) * 2); } } }",
            "@container hero322 (min-width: 120rem) { @layer skin322 { :is(.a322, .b322\\:322):where(.c322):has(> .d322) { scroll-margin-block-start: var(--smbs, 32rem); } } }",
            "@font-face { font-family: 'U1933'; src: url('u1933.woff2') format('woff2'); unicode-range: U+00C0-00CF, U+263C-264C; }",
            ".bad\\:338[title=\"</style>\" i][data-d= { scroll-padding-block-start: var(--spbs, calc(40vh + 211px)); }",
            "/* unclosed </style> .skip338 { mix-blend-mode: soft-light; }",
            ".eof[data-p=\"open { background: url('eof338",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1933-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1933-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1939_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1939_1939;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: high) { @supports (scroll-timeline-name: --t) { .z\\:46[data-w=\"\u{00f7}\u{263d}\"] { text-emphasis-color: currentcolor; background: url(\"y\\5e z.svg\"); padding-inline-start: calc(var(--pis, calc(239px + 197px)) * 2); } } }",
            "@container hero323 (min-width: 122rem) { @layer skin323 { :is(.a323, .b323\\:323):where(.c323):has(> .d323) { scroll-margin-block-end: var(--smbe, 33rem); } } }",
            "@font-face { font-family: 'U1939'; src: url('u1939.woff2') format('woff2'); unicode-range: U+00D0-00DF, U+263D-264D; }",
            ".bad\\:339[title=\"</style>\" i][data-e= { scroll-padding-block-end: var(--spbe, calc(41vh + 223px)); }",
            "/* unclosed </style> .skip339 { mix-blend-mode: difference; }",
            ".eof[data-q=\"open { background: url('eof339",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1939-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1939-{i} {{ font-variant-east-asian: full-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1945_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1945_1945;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (view-transition-name: hero) { .z\\:47[data-x=\"\u{00f8}\u{263e}\"] { text-decoration-color: currentcolor; background: url(\"y\\5f z.svg\"); padding-inline-end: calc(var(--pie, calc(241px + 199px)) * 2); } } }",
            "@container hero324 (min-width: 124rem) { @layer skin324 { :is(.a324, .b324\\:324):where(.c324):has(> .d324) { scroll-margin-inline-start: var(--smis, 34rem); } } }",
            "@font-face { font-family: 'U1945'; src: url('u1945.woff2') format('woff2'); unicode-range: U+00E0-00EF, U+263E-264E; }",
            ".bad\\:340[title=\"</style>\" i][data-f= { scroll-padding-inline-start: var(--spis, calc(42vh + 227px)); }",
            "/* unclosed </style> .skip340 { mix-blend-mode: exclusion; }",
            ".eof[data-r=\"open { background: url('eof340",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1945-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1945-{i} {{ font-variant-alternates: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1951_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1951_1951;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (display-mode: standalone) { @supports (text-wrap: pretty) { .z\\:48[data-y=\"\u{00f9}\u{263f}\"] { border-block-start-color: currentcolor; background: url(\"y\\60 z.svg\"); padding-block-start: calc(var(--pbs, calc(251px + 211px)) * 2); } } }",
            "@container hero325 (min-width: 126rem) { @layer skin325 { :is(.a325, .b325\\:325):where(.c325):has(> .d325) { scroll-margin-inline-end: var(--smie, 35rem); } } }",
            "@font-face { font-family: 'U1951'; src: url('u1951.woff2') format('woff2'); unicode-range: U+00F0-00FF, U+263F-264F; }",
            ".bad\\:341[title=\"</style>\" i][data-g= { scroll-padding-inline-end: var(--spie, calc(43vh + 229px)); }",
            "/* unclosed </style> .skip341 { mix-blend-mode: hue; }",
            ".eof[data-s=\"open { background: url('eof341",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1951-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1951-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1957_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1957_1957;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (display-mode: minimal-ui) { @supports (scroll-gutter: stable) { .z\\:49[data-z=\"\u{00fa}\u{2640}\"] { border-block-end-color: currentcolor; background: url(\"y\\61 z.svg\"); padding-block-end: calc(var(--pbe, calc(257px + 223px)) * 2); } } }",
            "@container hero326 (min-width: 128rem) { @layer skin326 { :is(.a326, .b326\\:326):where(.c326):has(> .d326) { scroll-margin-block-start: var(--smbs, 36rem); } } }",
            "@font-face { font-family: 'U1957'; src: url('u1957.woff2') format('woff2'); unicode-range: U+0100-010F, U+2640-2650; }",
            ".bad\\:342[title=\"</style>\" i][data-h= { scroll-padding-block-start: var(--spbs, calc(44vh + 233px)); }",
            "/* unclosed </style> .skip342 { mix-blend-mode: saturation; }",
            ".eof[data-t=\"open { background: url('eof342",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1957-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1957-{i} {{ font-variant-emoji: text; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1963_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1963_1963;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (gap: 1rem) { .z\\:50[data-a=\"\u{00fb}\u{2641}\"] { border-inline-start-color: currentcolor; background: url(\"y\\62 z.svg\"); padding-inline-start: calc(var(--pis, calc(263px + 227px)) * 2); } } }",
            "@container hero327 (min-width: 130rem) { @layer skin327 { :is(.a327, .b327\\:327):where(.c327):has(> .d327) { scroll-margin-block-end: var(--smbe, 37rem); } } }",
            "@font-face { font-family: 'U1963'; src: url('u1963.woff2') format('woff2'); unicode-range: U+0110-011F, U+2641-2651; }",
            ".bad\\:343[title=\"</style>\" i][data-j= { scroll-padding-block-end: var(--spbe, calc(45vh + 239px)); }",
            "/* unclosed </style> .skip343 { mix-blend-mode: color; }",
            ".eof[data-u=\"open { background: url('eof343",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1963-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1963-{i} {{ font-style: italic; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1969_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1969_1969;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (display: subgrid) { .z\\:51[data-b=\"\u{00fc}\u{2642}\"] { border-inline-end-color: currentcolor; background: url(\"y\\63 z.svg\"); padding-inline-end: calc(var(--pie, calc(269px + 229px)) * 2); } } }",
            "@container hero328 (min-width: 132rem) { @layer skin328 { :is(.a328, .b328\\:328):where(.c328):has(> .d328) { scroll-margin-inline-start: var(--smis, 38rem); } } }",
            "@font-face { font-family: 'U1969'; src: url('u1969.woff2') format('woff2'); unicode-range: U+0120-012F, U+2642-2652; }",
            ".bad\\:344[title=\"</style>\" i][data-k= { scroll-padding-inline-start: var(--spis, calc(46vh + 241px)); }",
            "/* unclosed </style> .skip344 { mix-blend-mode: luminosity; }",
            ".eof[data-v=\"open { background: url('eof344",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1969-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1969-{i} {{ font-weight: 600; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1975_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1975_1975;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (text-overflow: ellipsis) { .z\\:52[data-c=\"\u{00fd}\u{2643}\"] { border-block-start-color: currentcolor; background: url(\"y\\64 z.svg\"); padding-block-start: calc(var(--pbs, calc(271px + 233px)) * 2); } } }",
            "@container hero329 (min-width: 134rem) { @layer skin329 { :is(.a329, .b329\\:329):where(.c329):has(> .d329) { scroll-margin-inline-end: var(--smie, 39rem); } } }",
            "@font-face { font-family: 'U1975'; src: url('u1975.woff2') format('woff2'); unicode-range: U+0130-013F, U+2643-2653; }",
            ".bad\\:345[title=\"</style>\" i][data-m= { scroll-padding-inline-end: var(--spie, calc(47vh + 251px)); }",
            "/* unclosed </style> .skip345 { mix-blend-mode: multiply; }",
            ".eof[data-w=\"open { background: url('eof345",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1975-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1975-{i} {{ font-size-adjust: 0.5; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1981_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1981_1981;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (pointer: fine) { @supports (overflow-wrap: anywhere) { .z\\:53[data-d=\"\u{00fe}\u{2644}\"] { border-block-end-color: currentcolor; background: url(\"y\\65 z.svg\"); padding-block-end: calc(var(--pbe, calc(277px + 239px)) * 2); } } }",
            "@container hero330 (min-width: 136rem) { @layer skin330 { :is(.a330, .b330\\:330):where(.c330):has(> .d330) { scroll-margin-block-start: var(--smbs, 40rem); } } }",
            "@font-face { font-family: 'U1981'; src: url('u1981.woff2') format('woff2'); unicode-range: U+0140-014F, U+2644-2654; }",
            ".bad\\:346[title=\"</style>\" i][data-n= { scroll-padding-block-start: var(--spbs, calc(48vh + 257px)); }",
            "/* unclosed </style> .skip346 { mix-blend-mode: screen; }",
            ".eof[data-x=\"open { background: url('eof346",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1981-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1981-{i} {{ font-palette: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1987_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1987_1987;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (text-align-last: center) { .z\\:54[data-e=\"\u{00ff}\u{2645}\"] { border-inline-start-color: currentcolor; background: url(\"y\\66 z.svg\"); padding-inline-start: calc(var(--pis, calc(281px + 241px)) * 2); } } }",
            "@container hero331 (min-width: 138rem) { @layer skin331 { :is(.a331, .b331\\:331):where(.c331):has(> .d331) { scroll-margin-block-end: var(--smbe, 41rem); } } }",
            "@font-face { font-family: 'U1987'; src: url('u1987.woff2') format('woff2'); unicode-range: U+0150-015F, U+2645-2655; }",
            ".bad\\:347[title=\"</style>\" i][data-p= { scroll-padding-block-end: var(--spbe, calc(49vh + 263px)); }",
            "/* unclosed </style> .skip347 { mix-blend-mode: overlay; }",
            ".eof[data-y=\"open { background: url('eof347",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1987-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1987-{i} {{ font-variant-numeric: lining-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1993_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1993_1993;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (tab-size: 4) { .z\\:55[data-f=\"\u{0100}\u{2646}\"] { border-inline-end-color: currentcolor; background: url(\"y\\67 z.svg\"); padding-inline-end: calc(var(--pie, calc(283px + 251px)) * 2); } } }",
            "@container hero332 (min-width: 140rem) { @layer skin332 { :is(.a332, .b332\\:332):where(.c332):has(> .d332) { scroll-margin-inline-start: var(--smis, 42rem); } } }",
            "@font-face { font-family: 'U1993'; src: url('u1993.woff2') format('woff2'); unicode-range: U+0160-016F, U+2646-2656; }",
            ".bad\\:348[title=\"</style>\" i][data-q= { scroll-padding-inline-start: var(--spis, calc(50vh + 269px)); }",
            "/* unclosed </style> .skip348 { mix-blend-mode: darken; }",
            ".eof[data-z=\"open { background: url('eof348",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1993-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1993-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave1999_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x1999_1999;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: none) { @supports (caret-color: auto) { .z\\:56[data-g=\"\u{0101}\u{2647}\"] { border-block-start-color: currentcolor; background: url(\"y\\68 z.svg\"); padding-block-start: calc(var(--pbs, calc(293px + 257px)) * 2); } } }",
            "@container hero333 (min-width: 142rem) { @layer skin333 { :is(.a333, .b333\\:333):where(.c333):has(> .d333) { scroll-margin-inline-end: var(--smie, 43rem); } } }",
            "@font-face { font-family: 'U1999'; src: url('u1999.woff2') format('woff2'); unicode-range: U+0170-017F, U+2647-2657; }",
            ".bad\\:349[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(51vh + 271px)); }",
            "/* unclosed </style> .skip349 { mix-blend-mode: lighten; }",
            ".eof[data-a=\"open { background: url('eof349",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w1999-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w1999-{i} {{ font-variant-ligatures: discretionary-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2005_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2005_2005;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (accent-color: auto) { .z\\:57[data-h=\"\u{0102}\u{2648}\"] { border-block-end-color: currentcolor; background: url(\"y\\69 z.svg\"); padding-block-end: calc(var(--pbe, calc(299px + 263px)) * 2); } } }",
            "@container hero334 (min-width: 144rem) { @layer skin334 { :is(.a334, .b334\\:334):where(.c334):has(> .d334) { scroll-margin-block-start: var(--smbs, 44rem); } } }",
            "@font-face { font-family: 'U2005'; src: url('u2005.woff2') format('woff2'); unicode-range: U+0180-018F, U+2648-2658; }",
            ".bad\\:350[title=\"</style>\" i][data-s= { scroll-padding-block-start: var(--spbs, calc(52vh + 277px)); }",
            "/* unclosed </style> .skip350 { mix-blend-mode: color-dodge; }",
            ".eof[data-b=\"open { background: url('eof350",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2005-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2005-{i} {{ font-variant-east-asian: proportional-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2011_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2011_2011;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (color-scheme: dark) { .z\\:58[data-i=\"\u{0103}\u{2649}\"] { outline-color: currentcolor; background: url(\"y\\6a z.svg\"); margin-inline-start: calc(var(--mis, calc(307px + 269px)) * 2); } } }",
            "@container hero335 (min-width: 146rem) { @layer skin335 { :is(.a335, .b335\\:335):where(.c335):has(> .d335) { scroll-margin-block-end: var(--smbe, 45rem); } } }",
            "@font-face { font-family: 'U2011'; src: url('u2011.woff2') format('woff2'); unicode-range: U+0190-019F, U+2649-2659; }",
            ".bad\\:351[title=\"</style>\" i][data-t= { scroll-padding-block-end: var(--spbe, calc(53vh + 281px)); }",
            "/* unclosed </style> .skip351 { mix-blend-mode: hard-light; }",
            ".eof[data-c=\"open { background: url('eof351",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2011-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2011-{i} {{ font-variant-numeric: oldstyle-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2017_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2017_2017;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (scrollbar-color: auto) { .z\\:59[data-j=\"\u{0104}\u{264a}\"] { text-decoration-color: currentcolor; background: url(\"y\\6b z.svg\"); margin-inline-end: calc(var(--mie, calc(311px + 271px)) * 2); } } }",
            "@container hero336 (min-width: 148rem) { @layer skin336 { :is(.a336, .b336\\:336):where(.c336):has(> .d336) { scroll-margin-inline-start: var(--smis, 46rem); } } }",
            "@font-face { font-family: 'U2017'; src: url('u2017.woff2') format('woff2'); unicode-range: U+01A0-01AF, U+264A-265A; }",
            ".bad\\:352[title=\"</style>\" i][data-u= { scroll-padding-inline-start: var(--spis, calc(54vh + 283px)); }",
            "/* unclosed </style> .skip352 { mix-blend-mode: soft-light; }",
            ".eof[data-d=\"open { background: url('eof352",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2017-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2017-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2023_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2023_2023;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap: balance) { .z\\:60[data-k=\"\u{0105}\u{264b}\"] { text-emphasis-color: currentcolor; background: url(\"y\\6c z.svg\"); margin-block-start: calc(var(--mbs, calc(313px + 277px)) * 2); } } }",
            "@container hero337 (min-width: 150rem) { @layer skin337 { :is(.a337, .b337\\:337):where(.c337):has(> .d337) { scroll-margin-inline-end: var(--smie, 47rem); } } }",
            "@font-face { font-family: 'U2023'; src: url('u2023.woff2') format('woff2'); unicode-range: U+01B0-01BF, U+264B-265B; }",
            ".bad\\:353[title=\"</style>\" i][data-v= { scroll-padding-inline-end: var(--spie, calc(55vh + 293px)); }",
            "/* unclosed </style> .skip353 { mix-blend-mode: exclusion; }",
            ".eof[data-e=\"open { background: url('eof353",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2023-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2023-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2029_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2029_2029;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (overflow-clip-margin: 1px) { .z\\:61[data-l=\"\u{0106}\u{264c}\"] { column-rule-color: currentcolor; background: url(\"y\\6d z.svg\"); margin-block-end: calc(var(--mbe, calc(317px + 281px)) * 2); } } }",
            "@container hero338 (min-width: 152rem) { @layer skin338 { :is(.a338, .b338\\:338):where(.c338):has(> .d338) { scroll-margin-block-start: var(--smbs, 48rem); } } }",
            "@font-face { font-family: 'U2029'; src: url('u2029.woff2') format('woff2'); unicode-range: U+01C0-01CF, U+264C-265C; }",
            ".bad\\:354[title=\"</style>\" i][data-w= { scroll-padding-block-start: var(--spbs, calc(56vh + 299px)); }",
            "/* unclosed </style> .skip354 { mix-blend-mode: color-burn; }",
            ".eof[data-f=\"open { background: url('eof354",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2029-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2029-{i} {{ font-variant-alternates: historical-forms; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2035_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2035_2035;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: high) { @supports (aspect-ratio: 16 / 9) { .z\\:62[data-m=\"\u{0107}\u{264d}\"] { flood-color: currentcolor; background: url(\"y\\6e z.svg\"); inset-inline-start: calc(var(--iis, calc(331px + 283px)) * 2); } } }",
            "@container hero339 (min-width: 154rem) { @layer skin339 { :is(.a339, .b339\\:339):where(.c339):has(> .d339) { scroll-margin-block-end: var(--smbe, 49rem); } } }",
            "@font-face { font-family: 'U2035'; src: url('u2035.woff2') format('woff2'); unicode-range: U+01D0-01DF, U+264D-265D; }",
            ".bad\\:355[title=\"</style>\" i][data-x= { scroll-padding-block-end: var(--spbe, calc(57vh + 307px)); }",
            "/* unclosed </style> .skip355 { mix-blend-mode: hue; }",
            ".eof[data-g=\"open { background: url('eof355",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2035-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2035-{i} {{ font-variant-ligatures: no-common-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2041_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2041_2041;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (contain: layout style) { .z\\:63[data-n=\"\u{0108}\u{264e}\"] { lighting-color: currentcolor; background: url(\"y\\6f z.svg\"); inset-inline-end: calc(var(--iie, calc(337px + 293px)) * 2); } } }",
            "@container hero340 (min-width: 156rem) { @layer skin340 { :is(.a340, .b340\\:340):where(.c340):has(> .d340) { scroll-margin-inline-start: var(--smis, 50rem); } } }",
            "@font-face { font-family: 'U2041'; src: url('u2041.woff2') format('woff2'); unicode-range: U+01E0-01EF, U+264E-265E; }",
            ".bad\\:356[title=\"</style>\" i][data-y= { scroll-padding-inline-start: var(--spis, calc(58vh + 311px)); }",
            "/* unclosed </style> .skip356 { mix-blend-mode: saturation; }",
            ".eof[data-h=\"open { background: url('eof356",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2041-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2041-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2047_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2047_2047;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: fast) { @supports (scroll-snap-type: y mandatory) { .z\\:64[data-o=\"\u{0109}\u{264f}\"] { stop-color: currentcolor; background: url(\"y\\70 z.svg\"); inset-block-start: calc(var(--ibs, calc(347px + 307px)) * 2); } } }",
            "@container hero341 (min-width: 158rem) { @layer skin341 { :is(.a341, .b341\\:341):where(.c341):has(> .d341) { scroll-margin-inline-end: var(--smie, 51rem); } } }",
            "@font-face { font-family: 'U2047'; src: url('u2047.woff2') format('woff2'); unicode-range: U+01F0-01FF, U+264F-265F; }",
            ".bad\\:357[title=\"</style>\" i][data-z= { scroll-padding-inline-end: var(--spie, calc(59vh + 313px)); }",
            "/* unclosed </style> .skip357 { mix-blend-mode: color; }",
            ".eof[data-i=\"open { background: url('eof357",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2047-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2047-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2053_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2053_2053;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: none) { @supports (scroll-gutter: stable) { .z\\:65[data-p=\"\u{010a}\u{2650}\"] { stroke-color: currentcolor; background: url(\"y\\71 z.svg\"); inset-block-end: calc(var(--ibe, calc(349px + 311px)) * 2); } } }",
            "@container hero342 (min-width: 160rem) { @layer skin342 { :is(.a342, .b342\\:342):where(.c342):has(> .d342) { scroll-margin-block-end: var(--smbe, 52rem); } } }",
            "@font-face { font-family: 'U2053'; src: url('u2053.woff2') format('woff2'); unicode-range: U+0200-020F, U+2650-2660; }",
            ".bad\\:358[title=\"</style>\" i][data-a= { scroll-padding-block-end: var(--spbe, calc(60vh + 317px)); }",
            "/* unclosed </style> .skip358 { mix-blend-mode: luminosity; }",
            ".eof[data-j=\"open { background: url('eof358",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2053-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2053-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2059_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2059_2059;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: none) { @supports (text-underline-offset: 2px) { .z\\:66[data-q=\"\u{010b}\u{2651}\"] { fill-color: currentcolor; background: url(\"y\\72 z.svg\"); padding-inline-start: calc(var(--pis, calc(353px + 313px)) * 2); } } }",
            "@container hero343 (min-width: 162rem) { @layer skin343 { :is(.a343, .b343\\:343):where(.c343):has(> .d343) { scroll-margin-inline-start: var(--smis, 53rem); } } }",
            "@font-face { font-family: 'U2059'; src: url('u2059.woff2') format('woff2'); unicode-range: U+0210-021F, U+2651-2661; }",
            ".bad\\:359[title=\"</style>\" i][data-b= { scroll-padding-inline-start: var(--spis, calc(61vh + 331px)); }",
            "/* unclosed </style> .skip359 { mix-blend-mode: normal; }",
            ".eof[data-k=\"open { background: url('eof359",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2059-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2059-{i} {{ font-variant-numeric: proportional-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2065_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2065_2065;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (text-align-last: right) { .z\\:67[data-r=\"\u{010c}\u{2652}\"] { border-top-color: currentcolor; background: url(\"y\\73 z.svg\"); padding-inline-end: calc(var(--pie, calc(359px + 317px)) * 2); } } }",
            "@container hero344 (min-width: 164rem) { @layer skin344 { :is(.a344, .b344\\:344):where(.c344):has(> .d344) { scroll-margin-inline-end: var(--smie, 54rem); } } }",
            "@font-face { font-family: 'U2065'; src: url('u2065.woff2') format('woff2'); unicode-range: U+0220-022F, U+2652-2662; }",
            ".bad\\:360[title=\"</style>\" i][data-c= { scroll-padding-inline-end: var(--spie, calc(62vh + 337px)); }",
            "/* unclosed </style> .skip360 { mix-blend-mode: multiply; }",
            ".eof[data-l=\"open { background: url('eof360",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2065-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2065-{i} {{ font-variant-numeric: slashed-zero; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2071_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2071_2071;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (tab-size: 2) { .z\\:68[data-s=\"\u{010d}\u{2653}\"] { border-bottom-color: currentcolor; background: url(\"y\\74 z.svg\"); padding-block-start: calc(var(--pbs, calc(367px + 331px)) * 2); } } }",
            "@container hero345 (min-width: 166rem) { @layer skin345 { :is(.a345, .b345\\:345):where(.c345):has(> .d345) { scroll-margin-block-start: var(--smbs, 55rem); } } }",
            "@font-face { font-family: 'U2071'; src: url('u2071.woff2') format('woff2'); unicode-range: U+0230-023F, U+2653-2663; }",
            ".bad\\:361[title=\"</style>\" i][data-d= { scroll-padding-block-start: var(--spbs, calc(63vh + 347px)); }",
            "/* unclosed </style> .skip361 { mix-blend-mode: screen; }",
            ".eof[data-m=\"open { background: url('eof361",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2071-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2071-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2077_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2077_2077;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (caret-color: currentcolor) { .z\\:69[data-t=\"\u{010e}\u{2654}\"] { border-left-color: currentcolor; background: url(\"y\\75 z.svg\"); padding-block-end: calc(var(--pbe, calc(373px + 337px)) * 2); } } }",
            "@container hero346 (min-width: 168rem) { @layer skin346 { :is(.a346, .b346\\:346):where(.c346):has(> .d346) { scroll-margin-block-end: var(--smbe, 56rem); } } }",
            "@font-face { font-family: 'U2077'; src: url('u2077.woff2') format('woff2'); unicode-range: U+0240-024F, U+2654-2664; }",
            ".bad\\:362[title=\"</style>\" i][data-e= { scroll-padding-block-end: var(--spbe, calc(64vh + 349px)); }",
            "/* unclosed </style> .skip362 { mix-blend-mode: overlay; }",
            ".eof[data-n=\"open { background: url('eof362",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2077-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2077-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2083_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2083_2083;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: none) { @supports (color-scheme: light) { .z\\:70[data-u=\"\u{010f}\u{2655}\"] { border-right-color: currentcolor; background: url(\"y\\76 z.svg\"); margin-inline-start: calc(var(--mis, calc(379px + 347px)) * 2); } } }",
            "@container hero347 (min-width: 170rem) { @layer skin347 { :is(.a347, .b347\\:347):where(.c347):has(> .d347) { scroll-margin-inline-start: var(--smis, 57rem); } } }",
            "@font-face { font-family: 'U2083'; src: url('u2083.woff2') format('woff2'); unicode-range: U+0250-025F, U+2655-2665; }",
            ".bad\\:363[title=\"</style>\" i][data-f= { scroll-padding-inline-start: var(--spis, calc(65vh + 353px)); }",
            "/* unclosed </style> .skip363 { mix-blend-mode: darken; }",
            ".eof[data-o=\"open { background: url('eof363",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2083-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2083-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2089_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2089_2089;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (accent-color: currentcolor) { .z\\:71[data-v=\"\u{0110}\u{2656}\"] { border-inline-start-color: currentcolor; background: url(\"y\\77 z.svg\"); margin-inline-end: calc(var(--mie, calc(383px + 349px)) * 2); } } }",
            "@container hero348 (min-width: 172rem) { @layer skin348 { :is(.a348, .b348\\:348):where(.c348):has(> .d348) { scroll-margin-inline-end: var(--smie, 58rem); } } }",
            "@font-face { font-family: 'U2089'; src: url('u2089.woff2') format('woff2'); unicode-range: U+0260-026F, U+2656-2666; }",
            ".bad\\:364[title=\"</style>\" i][data-g= { scroll-padding-inline-end: var(--spie, calc(66vh + 359px)); }",
            "/* unclosed </style> .skip364 { mix-blend-mode: lighten; }",
            ".eof[data-p=\"open { background: url('eof364",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2089-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2089-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2095_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2095_2095;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (text-wrap: pretty) { .z\\:72[data-w=\"\u{0111}\u{2657}\"] { border-inline-end-color: currentcolor; background: url(\"y\\78 z.svg\"); margin-block-start: calc(var(--mbs, calc(389px + 353px)) * 2); } } }",
            "@container hero349 (min-width: 174rem) { @layer skin349 { :is(.a349, .b349\\:349):where(.c349):has(> .d349) { scroll-margin-block-end: var(--smbe, 59rem); } } }",
            "@font-face { font-family: 'U2095'; src: url('u2095.woff2') format('woff2'); unicode-range: U+0270-027F, U+2657-2667; }",
            ".bad\\:365[title=\"</style>\" i][data-h= { scroll-padding-block-end: var(--spbe, calc(67vh + 367px)); }",
            "/* unclosed </style> .skip365 { mix-blend-mode: hard-light; }",
            ".eof[data-q=\"open { background: url('eof365",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2095-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2095-{i} {{ font-variant-east-asian: full-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2101_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2101_2101;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (text-align-last: justify) { .z\\:73[data-x=\"\u{0112}\u{2658}\"] { border-block-start-color: currentcolor; background: url(\"y\\79 z.svg\"); margin-block-end: calc(var(--mbe, calc(397px + 359px)) * 2); } } }",
            "@container hero350 (min-width: 176rem) { @layer skin350 { :is(.a350, .b350\\:350):where(.c350):has(> .d350) { scroll-margin-block-start: var(--smbs, 60rem); } } }",
            "@font-face { font-family: 'U2101'; src: url('u2101.woff2') format('woff2'); unicode-range: U+0280-028F, U+2658-2668; }",
            ".bad\\:366[title=\"</style>\" i][data-j= { scroll-padding-block-start: var(--spbs, calc(68vh + 373px)); }",
            "/* unclosed </style> .skip366 { mix-blend-mode: soft-light; }",
            ".eof[data-r=\"open { background: url('eof366",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2101-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2101-{i} {{ font-variant-east-asian: half-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2107_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2107_2107;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (color-scheme: dark light) { .z\\:74[data-y=\"\u{0113}\u{2659}\"] { border-block-end-color: currentcolor; background: url(\"y\\7a z.svg\"); padding-inline-start: calc(var(--pis, calc(401px + 367px)) * 2); } } }",
            "@container hero351 (min-width: 178rem) { @layer skin351 { :is(.a351, .b351\\:351):where(.c351):has(> .d351) { scroll-margin-block-end: var(--smbe, 61rem); } } }",
            "@font-face { font-family: 'U2107'; src: url('u2107.woff2') format('woff2'); unicode-range: U+0290-029F, U+2659-2669; }",
            ".bad\\:367[title=\"</style>\" i][data-k= { scroll-padding-block-end: var(--spbe, calc(69vh + 379px)); }",
            "/* unclosed </style> .skip367 { mix-blend-mode: exclusion; }",
            ".eof[data-s=\"open { background: url('eof367",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2107-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2107-{i} {{ font-variant-ligatures: common-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2113_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2113_2113;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (scrollbar-gutter: stable both-edges) { .z\\:75[data-z=\"\u{0114}\u{265a}\"] { outline-color: currentcolor; background: url(\"y\\61 z.svg\"); padding-inline-end: calc(var(--pie, calc(409px + 373px)) * 2); } } }",
            "@container hero352 (min-width: 180rem) { @layer skin352 { :is(.a352, .b352\\:352):where(.c352):has(> .d352) { scroll-margin-inline-start: var(--smis, 62rem); } } }",
            "@font-face { font-family: 'U2113'; src: url('u2113.woff2') format('woff2'); unicode-range: U+02A0-02AF, U+265A-266A; }",
            ".bad\\:368[title=\"</style>\" i][data-m= { scroll-padding-inline-start: var(--spis, calc(70vh + 383px)); }",
            "/* unclosed </style> .skip368 { mix-blend-mode: color-dodge; }",
            ".eof[data-t=\"open { background: url('eof368",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2113-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2113-{i} {{ font-variant-ligatures: historical-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2119_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2119_2119;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: none) { @supports (contain: paint) { .z\\:76[data-a=\"\u{0115}\u{265b}\"] { text-decoration-color: currentcolor; background: url(\"y\\62 z.svg\"); padding-block-start: calc(var(--pbs, calc(419px + 379px)) * 2); } } }",
            "@container hero353 (min-width: 182rem) { @layer skin353 { :is(.a353, .b353\\:353):where(.c353):has(> .d353) { scroll-margin-inline-end: var(--smie, 63rem); } } }",
            "@font-face { font-family: 'U2119'; src: url('u2119.woff2') format('woff2'); unicode-range: U+02B0-02BF, U+265B-266B; }",
            ".bad\\:369[title=\"</style>\" i][data-n= { scroll-padding-inline-end: var(--spie, calc(71vh + 389px)); }",
            "/* unclosed </style> .skip369 { mix-blend-mode: color-burn; }",
            ".eof[data-u=\"open { background: url('eof369",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2119-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2119-{i} {{ font-variant-ligatures: no-discretionary-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2125_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2125_2125;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: standard) { @supports (overflow-clip-margin: content-box) { .z\\:77[data-b=\"\u{0116}\u{265c}\"] { text-emphasis-color: currentcolor; background: url(\"y\\63 z.svg\"); padding-block-end: calc(var(--pbe, calc(421px + 383px)) * 2); } } }",
            "@container hero354 (min-width: 184rem) { @layer skin354 { :is(.a354, .b354\\:354):where(.c354):has(> .d354) { scroll-margin-block-start: var(--smbs, 64rem); } } }",
            "@font-face { font-family: 'U2125'; src: url('u2125.woff2') format('woff2'); unicode-range: U+02C0-02CF, U+265C-266C; }",
            ".bad\\:370[title=\"</style>\" i][data-p= { scroll-padding-block-start: var(--spbs, calc(72vh + 397px)); }",
            "/* unclosed </style> .skip370 { mix-blend-mode: saturation; }",
            ".eof[data-v=\"open { background: url('eof370",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2125-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2125-{i} {{ font-variant-ligatures: contextual; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2131_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2131_2131;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: no-preference) { @supports (text-wrap: nowrap) { .z\\:78[data-c=\"\u{0117}\u{265d}\"] { text-decoration-color: currentcolor; background: url(\"y\\64 z.svg\"); padding-inline-start: calc(var(--pis, calc(431px + 389px)) * 2); } } }",
            "@container hero355 (min-width: 186rem) { @layer skin355 { :is(.a355, .b355\\:355):where(.c355):has(> .d355) { scroll-margin-block-end: var(--smbe, 65rem); } } }",
            "@font-face { font-family: 'U2131'; src: url('u2131.woff2') format('woff2'); unicode-range: U+02D0-02DF, U+265D-266D; }",
            ".bad\\:371[title=\"</style>\" i][data-q= { scroll-padding-block-end: var(--spbe, calc(73vh + 401px)); }",
            "/* unclosed </style> .skip371 { mix-blend-mode: hue; }",
            ".eof[data-w=\"open { background: url('eof371",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2131-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2131-{i} {{ font-variant-numeric: diagonal-fractions; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2137_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2137_2137;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: standard) { @supports (aspect-ratio: 4 / 3) { .z\\:79[data-d=\"\u{0118}\u{265e}\"] { caret-color: currentcolor; background: url(\"y\\65 z.svg\"); padding-inline-end: calc(var(--pie, calc(433px + 397px)) * 2); } } }",
            "@container hero356 (min-width: 188rem) { @layer skin356 { :is(.a356, .b356\\:356):where(.c356):has(> .d356) { scroll-margin-inline-start: var(--smis, 66rem); } } }",
            "@font-face { font-family: 'U2137'; src: url('u2137.woff2') format('woff2'); unicode-range: U+02E0-02EF, U+265E-266E; }",
            ".bad\\:372[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(74vh + 409px)); }",
            "/* unclosed </style> .skip372 { mix-blend-mode: color; }",
            ".eof[data-x=\"open { background: url('eof372",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2137-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2137-{i} {{ font-variant-numeric: stacked-fractions; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2143_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2143_2143;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: slow) { @supports (scroll-snap-align: start) { .z\\:80[data-e=\"\u{0119}\u{265f}\"] { column-rule-color: currentcolor; background: url(\"y\\66 z.svg\"); padding-inline-start: calc(var(--pis, calc(439px + 401px)) * 2); } } }",
            "@container hero357 (min-width: 190rem) { @layer skin357 { :is(.a357, .b357\\:357):where(.c357):has(> .d357) { scroll-margin-inline-end: var(--smie, 67rem); } } }",
            "@font-face { font-family: 'U2143'; src: url('u2143.woff2') format('woff2'); unicode-range: U+02F0-02FF, U+265F-266F; }",
            ".bad\\:373[title=\"</style>\" i][data-s= { scroll-padding-inline-end: var(--spie, calc(75vh + 419px)); }",
            "/* unclosed </style> .skip373 { mix-blend-mode: luminosity; }",
            ".eof[data-y=\"open { background: url('eof373",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2143-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2143-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2149_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2149_2149;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (text-align: match-parent) { .z\\:81[data-f=\"\u{011a}\u{2660}\"] { flood-color: currentcolor; background: url(\"y\\67 z.svg\"); padding-inline-end: calc(var(--pie, calc(443px + 409px)) * 2); } } }",
            "@container hero358 (min-width: 192rem) { @layer skin358 { :is(.a358, .b358\\:358):where(.c358):has(> .d358) { scroll-margin-block-start: var(--smbs, 68rem); } } }",
            "@font-face { font-family: 'U2149'; src: url('u2149.woff2') format('woff2'); unicode-range: U+0300-030F, U+2660-2670; }",
            ".bad\\:374[title=\"</style>\" i][data-t= { scroll-padding-block-start: var(--spbs, calc(76vh + 421px)); }",
            "/* unclosed </style> .skip374 { mix-blend-mode: soft-light; }",
            ".eof[data-z=\"open { background: url('eof374",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2149-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2149-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2155_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2155_2155;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (tab-size: 8) { .z\\:82[data-g=\"\u{011b}\u{2661}\"] { lighting-color: currentcolor; background: url(\"y\\68 z.svg\"); padding-block-start: calc(var(--pbs, calc(449px + 419px)) * 2); } } }",
            "@container hero359 (min-width: 194rem) { @layer skin359 { :is(.a359, .b359\\:359):where(.c359):has(> .d359) { scroll-margin-block-end: var(--smbe, 69rem); } } }",
            "@font-face { font-family: 'U2155'; src: url('u2155.woff2') format('woff2'); unicode-range: U+0310-031F, U+2661-2671; }",
            ".bad\\:375[title=\"</style>\" i][data-u= { scroll-padding-block-end: var(--spbe, calc(77vh + 431px)); }",
            "/* unclosed </style> .skip375 { mix-blend-mode: normal; }",
            ".eof[data-a=\"open { background: url('eof375",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2155-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2155-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2161_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2161_2161;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: none) { @supports (caret-color: auto) { .z\\:83[data-h=\"\u{011c}\u{2662}\"] { stroke-color: currentcolor; background: url(\"y\\69 z.svg\"); padding-block-end: calc(var(--pbe, calc(457px + 421px)) * 2); } } }",
            "@container hero360 (min-width: 196rem) { @layer skin360 { :is(.a360, .b360\\:360):where(.c360):has(> .d360) { scroll-margin-inline-start: var(--smis, 70rem); } } }",
            "@font-face { font-family: 'U2161'; src: url('u2161.woff2') format('woff2'); unicode-range: U+0320-032F, U+2662-2672; }",
            ".bad\\:376[title=\"</style>\" i][data-v= { scroll-padding-inline-start: var(--spis, calc(78vh + 433px)); }",
            "/* unclosed </style> .skip376 { mix-blend-mode: multiply; }",
            ".eof[data-b=\"open { background: url('eof376",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2161-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2161-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2167_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2167_2167;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: fine) { @supports (accent-color: currentcolor) { .z\\:84[data-i=\"\u{011d}\u{2663}\"] { fill-color: currentcolor; background: url(\"y\\6a z.svg\"); padding-block-end: calc(var(--pbe, calc(461px + 431px)) * 2); } } }",
            "@container hero361 (min-width: 198rem) { @layer skin361 { :is(.a361, .b361\\:361):where(.c361):has(> .d361) { scroll-margin-inline-end: var(--smie, 71rem); } } }",
            "@font-face { font-family: 'U2167'; src: url('u2167.woff2') format('woff2'); unicode-range: U+0330-033F, U+2663-2673; }",
            ".bad\\:377[title=\"</style>\" i][data-w= { scroll-padding-inline-end: var(--spie, calc(79vh + 439px)); }",
            "/* unclosed </style> .skip377 { mix-blend-mode: darken; }",
            ".eof[data-c=\"open { background: url('eof377",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2167-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2167-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2173_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2173_2173;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: hover) { @supports (color-scheme: only light) { .z\\:85[data-j=\"\u{011e}\u{2664}\"] { stop-color: currentcolor; background: url(\"y\\6b z.svg\"); margin-inline-start: calc(var(--mis, calc(463px + 433px)) * 2); } } }",
            "@container hero362 (min-width: 200rem) { @layer skin362 { :is(.a362, .b362\\:362):where(.c362):has(> .d362) { scroll-margin-block-start: var(--smbs, 72rem); } } }",
            "@font-face { font-family: 'U2173'; src: url('u2173.woff2') format('woff2'); unicode-range: U+0340-034F, U+2664-2674; }",
            ".bad\\:378[title=\"</style>\" i][data-x= { scroll-padding-block-start: var(--spbs, calc(80vh + 443px)); }",
            "/* unclosed </style> .skip378 { mix-blend-mode: screen; }",
            ".eof[data-d=\"open { background: url('eof378",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2173-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2173-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2179_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2179_2179;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-hover: none) { @supports (scrollbar-width: thin) { .z\\:86[data-k=\"\u{011f}\u{2665}\"] { border-top-color: currentcolor; background: url(\"y\\6c z.svg\"); margin-inline-end: calc(var(--mie, calc(467px + 439px)) * 2); } } }",
            "@container hero363 (min-width: 202rem) { @layer skin363 { :is(.a363, .b363\\:363):where(.c363):has(> .d363) { scroll-margin-block-end: var(--smbe, 73rem); } } }",
            "@font-face { font-family: 'U2179'; src: url('u2179.woff2') format('woff2'); unicode-range: U+0350-035F, U+2665-2675; }",
            ".bad\\:379[title=\"</style>\" i][data-y= { scroll-padding-block-end: var(--spbe, calc(81vh + 449px)); }",
            "/* unclosed </style> .skip379 { mix-blend-mode: overlay; }",
            ".eof[data-e=\"open { background: url('eof379",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2179-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2179-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2185_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2185_2185;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (hover: hover) { @supports (text-wrap: balance) { .a\\:87[data-m=\"\u{0121}\u{2605}\"] { border-bottom-color: currentcolor; background: url(\"b\\6c c.svg\"); padding-inline-start: calc(var(--pis, calc(479px + 443px)) * 2); } } }",
            "@container card364 (min-width: 204rem) { @layer theme364 { :is(.a364, .b364\\:364):where(.c364):has(> .d364) { scroll-margin-inline-end: var(--smie, 74rem); } } }",
            "@font-face { font-family: 'U2185'; src: url('u2185.woff2') format('woff2'); unicode-range: U+0360-036F, U+2605-2615; }",
            ".bad\\:385[title=\"</style>\" i][data-z= { scroll-padding-inline-start: var(--spis, calc(83vh + 457px)); }",
            "/* unclosed </style> .skip385 { isolation: isolate; }",
            ".eof[data-e=\"open { background: url('eof385",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2185-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2185-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2191_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2191_2191;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (pointer: fine) { @supports (aspect-ratio: 1) { .b\\:88[data-n=\"\u{0123}\u{266a}\"] { border-left-color: currentcolor; background: url(\"c\\6c d.svg\"); padding-block-end: calc(var(--pbe, calc(487px + 449px)) * 2); } } }",
            "@container nav365 (min-width: 206rem) { @layer layout365 { :is(.a365, .b365\\:365):where(.c365):has(> .d365) { scroll-margin-inline-start: var(--smis, 75rem); } } }",
            "@font-face { font-family: 'U2191'; src: url('u2191.woff2') format('woff2'); unicode-range: U+0370-037F, U+266A-267A; }",
            ".bad\\:391[title=\"</style>\" i][data-w= { scroll-padding-inline-end: var(--spie, calc(85vh + 461px)); }",
            "/* unclosed </style> .skip391 { backdrop-filter: blur(4px); }",
            ".eof[data-e=\"open { background: url('eof391",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2191-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2191-{i} {{ font-variant-ligatures: discretionary-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2197_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2197_2197;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (container-type: inline-size) { .c\\:89[data-p=\"\u{0125}\u{266b}\"] { border-right-color: currentcolor; background: url(\"d\\6c e.svg\"); padding-block-start: calc(var(--pbs, calc(491px + 457px)) * 2); } } }",
            "@container feed366 (min-width: 208rem) { @layer base366 { :is(.a366, .b366\\:366):where(.c366):has(> .d366) { scroll-margin-block-start: var(--smbs, 76rem); } } }",
            "@font-face { font-family: 'U2197'; src: url('u2197.woff2') format('woff2'); unicode-range: U+0380-038F, U+266B-267B; }",
            ".bad\\:397[title=\"</style>\" i][data-q= { scroll-padding-block-start: var(--spbs, calc(87vh + 463px)); }",
            "/* unclosed </style> .skip397 { overscroll-behavior: contain; }",
            ".eof[data-e=\"open { background: url('eof397",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2197-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2197-{i} {{ font-optical-sizing: auto; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2203_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2203_2203;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (scroll-snap-type: y mandatory) { .d\\:90[data-q=\"\u{0127}\u{266c}\"] { border-inline-start-color: currentcolor; background: url(\"e\\6c f.svg\"); margin-block-start: calc(var(--mbs, calc(499px + 461px)) * 2); } } }",
            "@container pane367 (min-width: 210rem) { @layer grid367 { :is(.a367, .b367\\:367):where(.c367):has(> .d367) { scroll-margin-block-end: var(--smbe, 77rem); } } }",
            "@font-face { font-family: 'U2203'; src: url('u2203.woff2') format('woff2'); unicode-range: U+0390-039F, U+266C-267C; }",
            ".bad\\:403[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(89vh + 467px)); }",
            "/* unclosed </style> .skip403 { touch-action: pan-y; }",
            ".eof[data-e=\"open { background: url('eof403",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2203-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2203-{i} {{ font-variation-settings: 'wght' 500; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2209_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2209_2209;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (text-decoration-thickness: from-font) { .e\\:91[data-r=\"\u{0129}\u{266d}\"] { border-inline-end-color: currentcolor; background: url(\"f\\6c g.svg\"); margin-block-end: calc(var(--mbe, calc(503px + 463px)) * 2); } } }",
            "@container shell368 (min-width: 212rem) { @layer comp368 { :is(.a368, .b368\\:368):where(.c368):has(> .d368) { scroll-margin-inline-end: var(--smie, 78rem); } } }",
            "@font-face { font-family: 'U2209'; src: url('u2209.woff2') format('woff2'); unicode-range: U+03A0-03AF, U+266D-267D; }",
            ".bad\\:409[title=\"</style>\" i][data-s= { scroll-padding-inline-start: var(--spis, calc(91vh + 471px)); }",
            "/* unclosed </style> .skip409 { scroll-behavior: smooth; }",
            ".eof[data-e=\"open { background: url('eof409",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2209-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2209-{i} {{ font-stretch: semi-condensed; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2215_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2215_2215;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (overflow-anchor: none) { .f\\:92[data-s=\"\u{012b}\u{266e}\"] { border-block-start-color: currentcolor; background: url(\"g\\6c h.svg\"); padding-inline-end: calc(var(--pie, calc(509px + 467px)) * 2); } } }",
            "@container hero369 (min-width: 214rem) { @layer skin369 { :is(.a369, .b369\\:369):where(.c369):has(> .d369) { scroll-margin-block-start: var(--smbs, 79rem); } } }",
            "@font-face { font-family: 'U2215'; src: url('u2215.woff2') format('woff2'); unicode-range: U+03B0-03BF, U+266E-267E; }",
            ".bad\\:415[title=\"</style>\" i][data-t= { scroll-padding-block-end: var(--spbe, calc(93vh + 479px)); }",
            "/* unclosed </style> .skip415 { accent-color: auto; }",
            ".eof[data-e=\"open { background: url('eof415",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2215-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2215-{i} {{ font-palette: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2221_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2221_2221;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (color-scheme: dark light) { .g\\:93[data-t=\"\u{012d}\u{266f}\"] { border-block-end-color: currentcolor; background: url(\"h\\6c i.svg\"); padding-inline-start: calc(var(--pis, calc(521px + 479px)) * 2); } } }",
            "@container card370 (min-width: 216rem) { @layer theme370 { :is(.a370, .b370\\:370):where(.c370):has(> .d370) { scroll-margin-inline-start: var(--smis, 80rem); } } }",
            "@font-face { font-family: 'U2221'; src: url('u2221.woff2') format('woff2'); unicode-range: U+03C0-03CF, U+266F-267F; }",
            ".bad\\:421[title=\"</style>\" i][data-u= { scroll-padding-block-start: var(--spbs, calc(95vh + 487px)); }",
            "/* unclosed </style> .skip421 { caret-color: auto; }",
            ".eof[data-e=\"open { background: url('eof421",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2221-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2221-{i} {{ font-synthesis: weight; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2227_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2227_2227;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (text-emphasis: filled dot) { .h\\:94[data-u=\"\u{012f}\u{2670}\"] { border-top-color: currentcolor; background: url(\"i\\6c j.svg\"); padding-block-start: calc(var(--pbs, calc(523px + 487px)) * 2); } } }",
            "@container nav371 (min-width: 218rem) { @layer layout371 { :is(.a371, .b371\\:371):where(.c371):has(> .d371) { scroll-margin-block-end: var(--smbe, 81rem); } } }",
            "@font-face { font-family: 'U2227'; src: url('u2227.woff2') format('woff2'); unicode-range: U+03D0-03DF, U+2670-2680; }",
            ".bad\\:427[title=\"</style>\" i][data-v= { scroll-padding-inline-end: var(--spie, calc(97vh + 491px)); }",
            "/* unclosed </style> .skip427 { will-change: transform; }",
            ".eof[data-e=\"open { background: url('eof427",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2227-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2227-{i} {{ font-variant-alternates: stylistic; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2233_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2233_2233;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (resolution: 2dppx) { @supports (text-underline-offset: 2px) { .i\\:95[data-v=\"\u{0131}\u{2671}\"] { border-bottom-color: currentcolor; background: url(\"j\\6c k.svg\"); padding-block-end: calc(var(--pbe, calc(541px + 491px)) * 2); } } }",
            "@container feed372 (min-width: 220rem) { @layer base372 { :is(.a372, .b372\\:372):where(.c372):has(> .d372) { scroll-margin-inline-end: var(--smie, 82rem); } } }",
            "@font-face { font-family: 'U2233'; src: url('u2233.woff2') format('woff2'); unicode-range: U+03E0-03EF, U+2671-2681; }",
            ".bad\\:433[title=\"</style>\" i][data-w= { scroll-padding-block-end: var(--spbe, calc(99vh + 499px)); }",
            "/* unclosed </style> .skip433 { content-visibility: auto; }",
            ".eof[data-e=\"open { background: url('eof433",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2233-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2233-{i} {{ font-feature-settings: 'liga' 1; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2239_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2239_2239;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (scripting: enabled) { @supports (text-wrap: pretty) { .j\\:96[data-w=\"\u{0133}\u{2672}\"] { border-left-color: currentcolor; background: url(\"k\\6c m.svg\"); margin-inline-start: calc(var(--mis, calc(547px + 499px)) * 2); } } }",
            "@container pane373 (min-width: 222rem) { @layer grid373 { :is(.a373, .b373\\:373):where(.c373):has(> .d373) { scroll-margin-block-start: var(--smbs, 83rem); } } }",
            "@font-face { font-family: 'U2239'; src: url('u2239.woff2') format('woff2'); unicode-range: U+03F0-03FF, U+2672-2682; }",
            ".bad\\:439[title=\"</style>\" i][data-x= { scroll-padding-inline-start: var(--spis, calc(101vh + 503px)); }",
            "/* unclosed </style> .skip439 { appearance: none; }",
            ".eof[data-e=\"open { background: url('eof439",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2239-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2239-{i} {{ font-variant-east-asian: proportional-width; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2245_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2245_2245;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (update: fast) { @supports (white-space-collapse: collapse) { .k\\:97[data-x=\"\u{0135}\u{2673}\"] { border-right-color: currentcolor; background: url(\"m\\6c n.svg\"); margin-inline-end: calc(var(--mie, calc(557px + 503px)) * 2); } } }",
            "@container shell374 (min-width: 224rem) { @layer comp374 { :is(.a374, .b374\\:374):where(.c374):has(> .d374) { scroll-margin-block-end: var(--smbe, 84rem); } } }",
            "@font-face { font-family: 'U2245'; src: url('u2245.woff2') format('woff2'); unicode-range: U+0400-040F, U+2673-2683; }",
            ".bad\\:445[title=\"</style>\" i][data-y= { scroll-padding-inline-end: var(--spie, calc(103vh + 509px)); }",
            "/* unclosed </style> .skip445 { field-sizing: content; }",
            ".eof[data-e=\"open { background: url('eof445",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2245-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2245-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2251_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2251_2251;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (any-pointer: coarse) { @supports (text-box-trim: both) { .m\\:98[data-y=\"\u{0137}\u{2674}\"] { border-inline-start-color: currentcolor; background: url(\"n\\6c p.svg\"); padding-inline-start: calc(var(--pis, calc(563px + 509px)) * 2); } } }",
            "@container hero375 (min-width: 226rem) { @layer skin375 { :is(.a375, .b375\\:375):where(.c375):has(> .d375) { scroll-margin-inline-start: var(--smis, 85rem); } } }",
            "@font-face { font-family: 'U2251'; src: url('u2251.woff2') format('woff2'); unicode-range: U+0410-041F, U+2674-2684; }",
            ".bad\\:451[title=\"</style>\" i][data-z= { scroll-padding-block-start: var(--spbs, calc(105vh + 521px)); }",
            "/* unclosed </style> .skip451 { interpolate-size: allow-keywords; }",
            ".eof[data-e=\"open { background: url('eof451",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2251-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2251-{i} {{ font-variant-ligatures: historical-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2257_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2257_2257;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (print-color-adjust: exact) { .n\\:99[data-z=\"\u{0139}\u{2675}\"] { border-inline-end-color: currentcolor; background: url(\"p\\6c q.svg\"); padding-block-end: calc(var(--pbe, calc(569px + 521px)) * 2); } } }",
            "@container card376 (min-width: 228rem) { @layer theme376 { :is(.a376, .b376\\:376):where(.c376):has(> .d376) { scroll-margin-inline-end: var(--smie, 86rem); } } }",
            "@font-face { font-family: 'U2257'; src: url('u2257.woff2') format('woff2'); unicode-range: U+0420-042F, U+2675-2685; }",
            ".bad\\:457[title=\"</style>\" i][data-a= { scroll-padding-block-end: var(--spbe, calc(107vh + 523px)); }",
            "/* unclosed </style> .skip457 { image-rendering: pixelated; }",
            ".eof[data-e=\"open { background: url('eof457",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2257-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2257-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2263_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2263_2263;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (anchor-name: --a) { .p\\:100[data-a=\"\u{013b}\u{2676}\"] { border-block-start-color: currentcolor; background: url(\"q\\6c r.svg\"); padding-inline-end: calc(var(--pie, calc(571px + 523px)) * 2); } } }",
            "@container nav377 (min-width: 230rem) { @layer layout377 { :is(.a377, .b377\\:377):where(.c377):has(> .d377) { scroll-margin-block-start: var(--smbs, 87rem); } } }",
            "@font-face { font-family: 'U2263'; src: url('u2263.woff2') format('woff2'); unicode-range: U+0430-043F, U+2676-2686; }",
            ".bad\\:463[title=\"</style>\" i][data-b= { scroll-padding-inline-end: var(--spie, calc(109vh + 541px)); }",
            "/* unclosed </style> .skip463 { text-align-last: center; }",
            ".eof[data-e=\"open { background: url('eof463",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2263-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2263-{i} {{ font-variant-numeric: oldstyle-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2269_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2269_2269;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (display-mode: standalone) { @supports (position-anchor: --a) { .q\\:101[data-b=\"\u{013d}\u{2677}\"] { border-block-end-color: currentcolor; background: url(\"r\\6c s.svg\"); padding-block-start: calc(var(--pbs, calc(577px + 541px)) * 2); } } }",
            "@container feed378 (min-width: 232rem) { @layer base378 { :is(.a378, .b378\\:378):where(.c378):has(> .d378) { scroll-margin-block-end: var(--smbe, 88rem); } } }",
            "@font-face { font-family: 'U2269'; src: url('u2269.woff2') format('woff2'); unicode-range: U+0440-044F, U+2677-2687; }",
            ".bad\\:469[title=\"</style>\" i][data-c= { scroll-padding-block-start: var(--spbs, calc(111vh + 547px)); }",
            "/* unclosed </style> .skip469 { text-wrap-style: balance; }",
            ".eof[data-e=\"open { background: url('eof469",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2269-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2269-{i} {{ font-size-adjust: 0.5; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2275_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2275_2275;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (overflow-block: scroll) { @supports (scroll-timeline-name: --s) { .r\\:102[data-c=\"\u{013f}\u{2678}\"] { border-top-color: currentcolor; background: url(\"s\\6c t.svg\"); margin-block-start: calc(var(--mbs, calc(587px + 547px)) * 2); } } }",
            "@container pane379 (min-width: 234rem) { @layer grid379 { :is(.a379, .b379\\:379):where(.c379):has(> .d379) { scroll-margin-inline-end: var(--smie, 89rem); } } }",
            "@font-face { font-family: 'U2275'; src: url('u2275.woff2') format('woff2'); unicode-range: U+0450-045F, U+2678-2688; }",
            ".bad\\:475[title=\"</style>\" i][data-d= { scroll-padding-block-end: var(--spbe, calc(113vh + 557px)); }",
            "/* unclosed </style> .skip475 { forced-color-adjust: none; }",
            ".eof[data-e=\"open { background: url('eof475",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2275-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2275-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2281_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2281_2281;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-data: reduce) { @supports (view-transition-name: hero) { .s\\:103[data-d=\"\u{0141}\u{2679}\"] { border-bottom-color: currentcolor; background: url(\"t\\6c u.svg\"); margin-block-end: calc(var(--mbe, calc(593px + 557px)) * 2); } } }",
            "@container shell380 (min-width: 236rem) { @layer comp380 { :is(.a380, .b380\\:380):where(.c380):has(> .d380) { scroll-margin-inline-start: var(--smis, 90rem); } } }",
            "@font-face { font-family: 'U2281'; src: url('u2281.woff2') format('woff2'); unicode-range: U+0460-046F, U+2679-2689; }",
            ".bad\\:481[title=\"</style>\" i][data-e= { scroll-padding-inline-end: var(--spie, calc(115vh + 563px)); }",
            "/* unclosed </style> .skip481 { contain-intrinsic-size: auto 300px; }",
            ".eof[data-e=\"open { background: url('eof481",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2281-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2281-{i} {{ font-synthesis-weight: none; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2287_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2287_2287;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (horizontal-viewport-segments: 2) { @supports (animation-timeline: scroll()) { .t\\:104[data-e=\"\u{0143}\u{267a}\"] { border-inline-start-color: currentcolor; background: url(\"u\\6c v.svg\"); padding-inline-start: calc(var(--pis, calc(599px + 563px)) * 2); } } }",
            "@container card381 (min-width: 238rem) { @layer theme381 { :is(.a381, .b381\\:381):where(.c381):has(> .d381) { scroll-margin-inline-end: var(--smie, 91rem); } } }",
            "@font-face { font-family: 'U2287'; src: url('u2287.woff2') format('woff2'); unicode-range: U+0470-047F, U+267A-268A; }",
            ".bad\\:487[title=\"</style>\" i][data-f= { scroll-padding-block-end: var(--spbe, calc(117vh + 569px)); }",
            "/* unclosed </style> .skip487 { transition-behavior: allow-discrete; }",
            ".eof[data-e=\"open { background: url('eof487",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2287-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2287-{i} {{ font-variation-settings: 'opsz' 14; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2293_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2293_2293;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: high) { @supports (scroll-timeline-axis: block) { .u\\:105[data-f=\"\u{0145}\u{267b}\"] { border-inline-end-color: currentcolor; background: url(\"v\\6c w.svg\"); padding-block-end: calc(var(--pbe, calc(601px + 569px)) * 2); } } }",
            "@container hero382 (min-width: 240rem) { @layer skin382 { :is(.a382, .b382\\:382):where(.c382):has(> .d382) { scroll-margin-block-start: var(--smbs, 92rem); } } }",
            "@font-face { font-family: 'U2293'; src: url('u2293.woff2') format('woff2'); unicode-range: U+0480-048F, U+267B-268B; }",
            ".bad\\:493[title=\"</style>\" i][data-g= { scroll-padding-block-start: var(--spbs, calc(119vh + 571px)); }",
            "/* unclosed </style> .skip493 { overlay: auto; }",
            ".eof[data-e=\"open { background: url('eof493",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2293-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2293-{i} {{ font-variant-emoji: unicode; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2299_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2299_2299;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (vertical-viewport-segments: 2) { @supports (animation-range: entry) { .v\\:106[data-g=\"\u{0147}\u{267c}\"] { border-inline-start-color: currentcolor; background: url(\"w\\6c x.svg\"); padding-inline-end: calc(var(--pie, calc(607px + 571px)) * 2); } } }",
            "@container nav383 (min-width: 242rem) { @layer layout383 { :is(.a383, .b383\\:383):where(.c383):has(> .d383) { scroll-margin-block-end: var(--smbe, 93rem); } } }",
            "@font-face { font-family: 'U2299'; src: url('u2299.woff2') format('woff2'); unicode-range: U+0490-049F, U+267C-268C; }",
            ".bad\\:499[title=\"</style>\" i][data-h= { scroll-padding-block-start: var(--spbs, calc(121vh + 577px)); }",
            "/* unclosed </style> .skip499 { scrollbar-gutter: stable; }",
            ".eof[data-e=\"open { background: url('eof499",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2299-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2299-{i} {{ font-variant-alternates: swash; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2305_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2305_2305;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (scroll-snap-align: start) { .w\\:107[data-h=\"\u{0149}\u{267d}\"] { border-inline-end-color: currentcolor; background: url(\"x\\6c y.svg\"); margin-inline-end: calc(var(--mie, calc(613px + 577px)) * 2); } } }",
            "@container feed384 (min-width: 244rem) { @layer base384 { :is(.a384, .b384\\:384):where(.c384):has(> .d384) { scroll-margin-inline-start: var(--smis, 94rem); } } }",
            "@font-face { font-family: 'U2305'; src: url('u2305.woff2') format('woff2'); unicode-range: U+04A0-04AF, U+267D-268D; }",
            ".bad\\:505[title=\"</style>\" i][data-j= { scroll-padding-inline-start: var(--spis, calc(123vh + 587px)); }",
            "/* unclosed </style> .skip505 { ruby-position: over; }",
            ".eof[data-e=\"open { background: url('eof505",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2305-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2305-{i} {{ font-variant-ligatures: contextual; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2311_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2311_2311;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (overflow-inline: scroll) { @supports (text-spacing-trim: trim-start) { .x\\:108[data-k=\"\u{014b}\u{267e}\"] { border-block-start-color: currentcolor; background: url(\"y\\6c z.svg\"); padding-inline-end: calc(var(--pie, calc(617px + 587px)) * 2); } } }",
            "@container pane385 (min-width: 246rem) { @layer grid385 { :is(.a385, .b385\\:385):where(.c385):has(> .d385) { scroll-margin-block-end: var(--smbe, 95rem); } } }",
            "@font-face { font-family: 'U2311'; src: url('u2311.woff2') format('woff2'); unicode-range: U+04B0-04BF, U+267E-268E; }",
            ".bad\\:511[title=\"</style>\" i][data-m= { scroll-padding-block-end: var(--spbe, calc(125vh + 593px)); }",
            "/* unclosed </style> .skip511 { box-decoration-break: clone; }",
            ".eof[data-e=\"open { background: url('eof511",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2311-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2311-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2317_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2317_2317;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: none) { @supports (text-wrap-mode: wrap) { .y\\:109[data-n=\"\u{014d}\u{267f}\"] { border-block-end-color: currentcolor; background: url(\"z\\6c a.svg\"); margin-block-start: calc(var(--mbs, calc(619px + 593px)) * 2); } } }",
            "@container card386 (min-width: 248rem) { @layer theme386 { :is(.a386, .b386\\:386):where(.c386):has(> .d386) { scroll-margin-inline-end: var(--smie, 96rem); } } }",
            "@font-face { font-family: 'U2317'; src: url('u2317.woff2') format('woff2'); unicode-range: U+04C0-04CF, U+267F-268F; }",
            ".bad\\:517[title=\"</style>\" i][data-p= { scroll-padding-inline-end: var(--spie, calc(127vh + 599px)); }",
            "/* unclosed </style> .skip517 { writing-mode: horizontal-tb; }",
            ".eof[data-e=\"open { background: url('eof517",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2317-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2317-{i} {{ font-variant-numeric: lining-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2323_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2323_2323;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: no-preference) { @supports (text-wrap-style: pretty) { .z\\:110[data-q=\"\u{014f}\u{2680}\"] { border-right-color: currentcolor; background: url(\"a\\6c b.svg\"); margin-block-end: calc(var(--mbe, calc(631px + 599px)) * 2); } } }",
            "@container shell387 (min-width: 250rem) { @layer comp387 { :is(.a387, .b387\\:387):where(.c387):has(> .d387) { scroll-margin-inline-start: var(--smis, 97rem); } } }",
            "@font-face { font-family: 'U2323'; src: url('u2323.woff2') format('woff2'); unicode-range: U+04D0-04DF, U+2680-2690; }",
            ".bad\\:523[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(129vh + 601px)); }",
            "/* unclosed </style> .skip523 { ruby-align: center; }",
            ".eof[data-e=\"open { background: url('eof523",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2323-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2323-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2329_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2329_2329;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (text-wrap-style: balance) { .z\\:111[data-q=\"\u{0151}\u{2681}\"] { border-left-color: currentcolor; background: url(\"a\\6d b.svg\"); margin-block-start: calc(var(--mbs, calc(632px + 600px)) * 2); } } }",
            "@container shell388 (min-width: 251rem) { @layer comp388 { :is(.a388, .b388\\:388):where(.c388):has(> .d388) { scroll-margin-inline-end: var(--smie, 98rem); } } }",
            "@font-face { font-family: 'U2329'; src: url('u2329.woff2') format('woff2'); unicode-range: U+04E0-04EF, U+2681-2691; }",
            ".bad\\:524[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(130vh + 602px)); }",
            "/* unclosed </style> .skip524 { ruby-position: over; }",
            ".eof[data-e=\"open { background: url('eof524",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2329-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2329-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2335_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2335_2335;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap-style: pretty) { .z\\:112[data-q=\"\u{0153}\u{2682}\"] { border-top-color: currentcolor; background: url(\"a\\6e b.svg\"); margin-inline-start: calc(var(--mis, calc(633px + 601px)) * 2); } } }",
            "@container shell389 (min-width: 252rem) { @layer comp389 { :is(.a389, .b389\\:389):where(.c389):has(> .d389) { scroll-margin-block-start: var(--smbs, 99rem); } } }",
            "@font-face { font-family: 'U2335'; src: url('u2335.woff2') format('woff2'); unicode-range: U+04F0-04FF, U+2682-2692; }",
            ".bad\\:525[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(131vh + 603px)); }",
            "/* unclosed </style> .skip525 { ruby-position: under; }",
            ".eof[data-e=\"open { background: url('eof525",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2335-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2335-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2341_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2341_2341;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (text-wrap-style: balance) { .z\\:113[data-q=\"\u{0155}\u{2683}\"] { border-bottom-color: currentcolor; background: url(\"a\\6f b.svg\"); margin-inline-end: calc(var(--mie, calc(634px + 602px)) * 2); } } }",
            "@container shell390 (min-width: 253rem) { @layer comp390 { :is(.a390, .b390\\:390):where(.c390):has(> .d390) { scroll-margin-block-end: var(--smbe, 100rem); } } }",
            "@font-face { font-family: 'U2341'; src: url('u2341.woff2') format('woff2'); unicode-range: U+0500-050F, U+2683-2693; }",
            ".bad\\:526[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(132vh + 604px)); }",
            "/* unclosed </style> .skip526 { font-kerning: normal; }",
            ".eof[data-e=\"open { background: url('eof526",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2341-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2341-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2347_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2347_2347;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: active) { @supports (text-wrap-style: pretty) { .z\\:114[data-q=\"\u{0157}\u{2684}\"] { border-inline-start-color: currentcolor; background: url(\"a\\70 b.svg\"); padding-inline-start: calc(var(--pis, calc(635px + 603px)) * 2); } } }",
            "@container shell391 (min-width: 254rem) { @layer comp391 { :is(.a391, .b391\\:391):where(.c391):has(> .d391) { scroll-margin-inline-start: var(--smis, 101rem); } } }",
            "@font-face { font-family: 'U2347'; src: url('u2347.woff2') format('woff2'); unicode-range: U+0510-051F, U+2684-2694; }",
            ".bad\\:527[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(133vh + 605px)); }",
            "/* unclosed </style> .skip527 { font-kerning: none; }",
            ".eof[data-e=\"open { background: url('eof527",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2347-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2347-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2353_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2353_2353;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:115[data-q=\"\u{0159}\u{2685}\"] { border-inline-end-color: currentcolor; background: url(\"a\\71 b.svg\"); padding-inline-end: calc(var(--pie, calc(636px + 604px)) * 2); } } }",
            "@container shell392 (min-width: 255rem) { @layer comp392 { :is(.a392, .b392\\:392):where(.c392):has(> .d392) { scroll-margin-inline-end: var(--smie, 102rem); } } }",
            "@font-face { font-family: 'U2353'; src: url('u2353.woff2') format('woff2'); unicode-range: U+0520-052F, U+2685-2695; }",
            ".bad\\:528[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(134vh + 606px)); }",
            "/* unclosed </style> .skip528 { font-kerning: auto; }",
            ".eof[data-e=\"open { background: url('eof528",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2353-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2353-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2359_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2359_2359;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:116[data-q=\"\u{015b}\u{2686}\"] { border-block-start-color: currentcolor; background: url(\"a\\72 b.svg\"); padding-block-start: calc(var(--pbs, calc(637px + 605px)) * 2); } } }",
            "@container shell393 (min-width: 256rem) { @layer comp393 { :is(.a393, .b393\\:393):where(.c393):has(> .d393) { scroll-margin-block-start: var(--smbs, 103rem); } } }",
            "@font-face { font-family: 'U2359'; src: url('u2359.woff2') format('woff2'); unicode-range: U+0530-053F, U+2686-2696; }",
            ".bad\\:529[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(135vh + 607px)); }",
            "/* unclosed </style> .skip529 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof529",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2359-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2359-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2365_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2365_2365;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: high) { @supports (text-wrap-style: balance) { .z\\:117[data-q=\"\u{015d}\u{2687}\"] { border-block-end-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-block-end: calc(var(--pbe, calc(638px + 606px)) * 2); } } }",
            "@container shell394 (min-width: 257rem) { @layer comp394 { :is(.a394, .b394\\:394):where(.c394):has(> .d394) { scroll-margin-block-end: var(--smbe, 104rem); } } }",
            "@font-face { font-family: 'U2365'; src: url('u2365.woff2') format('woff2'); unicode-range: U+0540-054F, U+2687-2697; }",
            ".bad\\:530[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(136vh + 608px)); }",
            "/* unclosed </style> .skip530 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof530",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2365-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2365-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2371_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2371_2371;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: high) { @supports (text-wrap-style: pretty) { .z\\:118[data-q=\"\u{015f}\u{2688}\"] { border-top-color: currentcolor; background: url(\"a\\74 b.svg\"); padding-inline-start: calc(var(--pis, calc(639px + 607px)) * 2); } } }",
            "@container shell395 (min-width: 258rem) { @layer comp395 { :is(.a395, .b395\\:395):where(.c395):has(> .d395) { scroll-margin-inline-start: var(--smis, 105rem); } } }",
            "@font-face { font-family: 'U2371'; src: url('u2371.woff2') format('woff2'); unicode-range: U+0550-055F, U+2688-2698; }",
            ".bad\\:531[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(137vh + 609px)); }",
            "/* unclosed </style> .skip531 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof531",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2371-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2371-{i} {{ font-variant-caps: normal; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2377_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2377_2377;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (text-wrap-style: balance) { .z\\:119[data-q=\"\u{0161}\u{2689}\"] { border-bottom-color: currentcolor; background: url(\"a\\75 b.svg\"); padding-inline-end: calc(var(--pie, calc(640px + 608px)) * 2); } } }",
            "@container shell396 (min-width: 259rem) { @layer comp396 { :is(.a396, .b396\\:396):where(.c396):has(> .d396) { scroll-margin-inline-end: var(--smie, 106rem); } } }",
            "@font-face { font-family: 'U2377'; src: url('u2377.woff2') format('woff2'); unicode-range: U+0560-056F, U+2689-2699; }",
            ".bad\\:532[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(138vh + 610px)); }",
            "/* unclosed </style> .skip532 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof532",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2377-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2377-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2383_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2383_2383;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (text-wrap-style: pretty) { .z\\:120[data-q=\"\u{0163}\u{268a}\"] { border-left-color: currentcolor; background: url(\"a\\76 b.svg\"); margin-block-start: calc(var(--mbs, calc(641px + 609px)) * 2); } } }",
            "@container shell397 (min-width: 260rem) { @layer comp397 { :is(.a397, .b397\\:397):where(.c397):has(> .d397) { scroll-margin-block-start: var(--smbs, 107rem); } } }",
            "@font-face { font-family: 'U2383'; src: url('u2383.woff2') format('woff2'); unicode-range: U+0570-057F, U+268A-269A; }",
            ".bad\\:533[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(139vh + 611px)); }",
            "/* unclosed </style> .skip533 { ruby-align: start; }",
            ".eof[data-e=\"open { background: url('eof533",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2383-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2383-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2389_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2389_2389;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (text-wrap-style: pretty) { .z\\:121[data-q=\"\u{0165}\u{268b}\"] { border-right-color: currentcolor; background: url(\"a\\77 b.svg\"); margin-block-end: calc(var(--mbe, calc(642px + 610px)) * 2); } } }",
            "@container shell398 (min-width: 261rem) { @layer comp398 { :is(.a398, .b398\\:398):where(.c398):has(> .d398) { scroll-margin-block-end: var(--smbe, 108rem); } } }",
            "@font-face { font-family: 'U2389'; src: url('u2389.woff2') format('woff2'); unicode-range: U+0580-058F, U+268B-269B; }",
            ".bad\\:534[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(140vh + 612px)); }",
            "/* unclosed </style> .skip534 { ruby-align: center; }",
            ".eof[data-e=\"open { background: url('eof534",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2389-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2389-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2395_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2395_2395;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: less) { @supports (text-wrap-style: balance) { .z\\:122[data-q=\"\u{0167}\u{268c}\"] { border-top-color: currentcolor; background: url(\"a\\78 b.svg\"); margin-inline-start: calc(var(--mis, calc(643px + 611px)) * 2); } } }",
            "@container shell399 (min-width: 262rem) { @layer comp399 { :is(.a399, .b399\\:399):where(.c399):has(> .d399) { scroll-margin-inline-start: var(--smis, 109rem); } } }",
            "@font-face { font-family: 'U2395'; src: url('u2395.woff2') format('woff2'); unicode-range: U+0590-059F, U+268C-269C; }",
            ".bad\\:535[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(141vh + 613px)); }",
            "/* unclosed </style> .skip535 { ruby-position: over; }",
            ".eof[data-e=\"open { background: url('eof535",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2395-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2395-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2401_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2401_2401;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: no-preference) { @supports (text-wrap-style: pretty) { .z\\:123[data-q=\"\u{0169}\u{268d}\"] { border-inline-start-color: currentcolor; background: url(\"a\\79 b.svg\"); padding-inline-start: calc(var(--pis, calc(644px + 612px)) * 2); } } }",
            "@container shell400 (min-width: 263rem) { @layer comp400 { :is(.a400, .b400\\:400):where(.c400):has(> .d400) { scroll-margin-inline-start: var(--smis, 110rem); } } }",
            "@font-face { font-family: 'U2401'; src: url('u2401.woff2') format('woff2'); unicode-range: U+05A0-05AF, U+268D-269D; }",
            ".bad\\:536[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(142vh + 614px)); }",
            "/* unclosed </style> .skip536 { ruby-position: under; }",
            ".eof[data-e=\"open { background: url('eof536",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2401-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2401-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2407_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2407_2407;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: none) { @supports (text-wrap-style: balance) { .z\\:124[data-q=\"\u{016b}\u{268e}\"] { border-inline-end-color: currentcolor; background: url(\"a\\7a b.svg\"); padding-inline-end: calc(var(--pie, calc(645px + 613px)) * 2); } } }",
            "@container shell401 (min-width: 264rem) { @layer comp401 { :is(.a401, .b401\\:401):where(.c401):has(> .d401) { scroll-margin-inline-end: var(--smie, 111rem); } } }",
            "@font-face { font-family: 'U2407'; src: url('u2407.woff2') format('woff2'); unicode-range: U+05B0-05BF, U+268E-269E; }",
            ".bad\\:537[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(143vh + 615px)); }",
            "/* unclosed </style> .skip537 { font-kerning: normal; }",
            ".eof[data-e=\"open { background: url('eof537",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2407-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2407-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2413_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2413_2413;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (forced-colors: none) { @supports (text-wrap-style: pretty) { .z\\:125[data-q=\"\u{016d}\u{268f}\"] { border-block-start-color: currentcolor; background: url(\"a\\61 b.svg\"); padding-block-start: calc(var(--pbs, calc(646px + 614px)) * 2); } } }",
            "@container shell402 (min-width: 265rem) { @layer comp402 { :is(.a402, .b402\\:402):where(.c402):has(> .d402) { scroll-margin-block-start: var(--smbs, 112rem); } } }",
            "@font-face { font-family: 'U2413'; src: url('u2413.woff2') format('woff2'); unicode-range: U+05C0-05CF, U+268F-269F; }",
            ".bad\\:538[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(144vh + 616px)); }",
            "/* unclosed </style> .skip538 { font-kerning: none; }",
            ".eof[data-e=\"open { background: url('eof538",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2413-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2413-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2419_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2419_2419;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: balance) { .z\\:126[data-q=\"\u{016f}\u{2690}\"] { border-block-end-color: currentcolor; background: url(\"a\\62 b.svg\"); padding-block-end: calc(var(--pbe, calc(647px + 615px)) * 2); } } }",
            "@container shell403 (min-width: 266rem) { @layer comp403 { :is(.a403, .b403\\:403):where(.c403):has(> .d403) { scroll-margin-block-end: var(--smbe, 113rem); } } }",
            "@font-face { font-family: 'U2419'; src: url('u2419.woff2') format('woff2'); unicode-range: U+05D0-05DF, U+2690-26A0; }",
            ".bad\\:539[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(145vh + 617px)); }",
            "/* unclosed </style> .skip539 { font-kerning: auto; }",
            ".eof[data-e=\"open { background: url('eof539",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2419-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2419-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2425_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2425_2425;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (dynamic-range: standard) { @supports (text-wrap-style: pretty) { .z\\:127[data-q=\"\u{0171}\u{2691}\"] { border-bottom-color: currentcolor; background: url(\"a\\63 b.svg\"); margin-inline-start: calc(var(--mis, calc(648px + 616px)) * 2); } } }",
            "@container shell404 (min-width: 267rem) { @layer comp404 { :is(.a404, .b404\\:404):where(.c404):has(> .d404) { scroll-margin-inline-start: var(--smis, 114rem); } } }",
            "@font-face { font-family: 'U2425'; src: url('u2425.woff2') format('woff2'); unicode-range: U+05E0-05EF, U+2691-26A1; }",
            ".bad\\:540[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(146vh + 618px)); }",
            "/* unclosed </style> .skip540 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof540",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2425-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2425-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2431_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2431_2431;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: pretty) { .z\\:128[data-q=\"\u{0173}\u{2692}\"] { border-top-color: currentcolor; background: url(\"a\\64 b.svg\"); margin-inline-end: calc(var(--mie, calc(649px + 617px)) * 2); } } }",
            "@container shell405 (min-width: 268rem) { @layer comp405 { :is(.a405, .b405\\:405):where(.c405):has(> .d405) { scroll-margin-inline-end: var(--smie, 115rem); } } }",
            "@font-face { font-family: 'U2431'; src: url('u2431.woff2') format('woff2'); unicode-range: U+05F0-05FF, U+2692-26A2; }",
            ".bad\\:541[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(147vh + 619px)); }",
            "/* unclosed </style> .skip541 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof541",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2431-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2431-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2437_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2437_2437;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: balance) { .z\\:129[data-q=\"\u{0175}\u{2693}\"] { border-right-color: currentcolor; background: url(\"a\\65 b.svg\"); margin-block-end: calc(var(--mbe, calc(650px + 618px)) * 2); } } }",
            "@container shell406 (min-width: 269rem) { @layer comp406 { :is(.a406, .b406\\:406):where(.c406):has(> .d406) { scroll-margin-block-end: var(--smbe, 116rem); } } }",
            "@font-face { font-family: 'U2437'; src: url('u2437.woff2') format('woff2'); unicode-range: U+0600-060F, U+2693-26A3; }",
            ".bad\\:542[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(148vh + 620px)); }",
            "/* unclosed </style> .skip542 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof542",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2437-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2437-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2443_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2443_2443;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: no-preference) { @supports (text-wrap-style: pretty) { .z\\:130[data-q=\"\u{0177}\u{2694}\"] { border-left-color: currentcolor; background: url(\"a\\66 b.svg\"); margin-block-start: calc(var(--mbs, calc(651px + 619px)) * 2); } } }",
            "@container shell407 (min-width: 270rem) { @layer comp407 { :is(.a407, .b407\\:407):where(.c407):has(> .d407) { scroll-margin-block-start: var(--smbs, 117rem); } } }",
            "@font-face { font-family: 'U2443'; src: url('u2443.woff2') format('woff2'); unicode-range: U+0610-061F, U+2694-26A4; }",
            ".bad\\:543[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(149vh + 621px)); }",
            "/* unclosed </style> .skip543 { ruby-align: center; }",
            ".eof[data-e=\"open { background: url('eof543",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2443-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2443-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2449_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2449_2449;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-motion: reduce) { @supports (text-wrap-style: balance) { .z\\:131[data-q=\"\u{0179}\u{2695}\"] { border-bottom-color: currentcolor; background: url(\"a\\67 b.svg\"); padding-block-start: calc(var(--pbs, calc(652px + 620px)) * 2); } } }",
            "@container shell408 (min-width: 271rem) { @layer comp408 { :is(.a408, .b408\\:408):where(.c408):has(> .d408) { scroll-margin-block-start: var(--smbs, 118rem); } } }",
            "@font-face { font-family: 'U2449'; src: url('u2449.woff2') format('woff2'); unicode-range: U+0620-062F, U+2695-26A5; }",
            ".bad\\:544[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(150vh + 622px)); }",
            "/* unclosed </style> .skip544 { ruby-position: over; }",
            ".eof[data-e=\"open { background: url('eof544",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2449-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2449-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2455_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2455_2455;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-reduced-transparency: reduce) { @supports (text-wrap-style: pretty) { .z\\:132[data-q=\"\u{017b}\u{2696}\"] { border-inline-start-color: currentcolor; background: url(\"a\\68 b.svg\"); padding-inline-start: calc(var(--pis, calc(653px + 621px)) * 2); } } }",
            "@container shell409 (min-width: 272rem) { @layer comp409 { :is(.a409, .b409\\:409):where(.c409):has(> .d409) { scroll-margin-inline-start: var(--smis, 119rem); } } }",
            "@font-face { font-family: 'U2455'; src: url('u2455.woff2') format('woff2'); unicode-range: U+0630-063F, U+2696-26A6; }",
            ".bad\\:545[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(151vh + 623px)); }",
            "/* unclosed </style> .skip545 { ruby-position: under; }",
            ".eof[data-e=\"open { background: url('eof545",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2455-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2455-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2461_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2461_2461;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (inverted-colors: inverted) { @supports (text-wrap-style: balance) { .z\\:133[data-q=\"\u{017d}\u{2697}\"] { border-inline-end-color: currentcolor; background: url(\"a\\69 b.svg\"); padding-inline-end: calc(var(--pie, calc(654px + 622px)) * 2); } } }",
            "@container shell410 (min-width: 273rem) { @layer comp410 { :is(.a410, .b410\\:410):where(.c410):has(> .d410) { scroll-margin-inline-end: var(--smie, 120rem); } } }",
            "@font-face { font-family: 'U2461'; src: url('u2461.woff2') format('woff2'); unicode-range: U+0640-064F, U+2697-26A7; }",
            ".bad\\:546[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(152vh + 624px)); }",
            "/* unclosed </style> .skip546 { font-kerning: normal; }",
            ".eof[data-e=\"open { background: url('eof546",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2461-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2461-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2467_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2467_2467;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (video-dynamic-range: standard) { @supports (text-wrap-style: pretty) { .z\\:134[data-q=\"\u{017f}\u{2698}\"] { border-top-color: currentcolor; background: url(\"a\\6a b.svg\"); padding-block-end: calc(var(--pbe, calc(655px + 623px)) * 2); } } }",
            "@container shell411 (min-width: 274rem) { @layer comp411 { :is(.a411, .b411\\:411):where(.c411):has(> .d411) { scroll-margin-block-end: var(--smbe, 121rem); } } }",
            "@font-face { font-family: 'U2467'; src: url('u2467.woff2') format('woff2'); unicode-range: U+0650-065F, U+2698-26A8; }",
            ".bad\\:547[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(153vh + 625px)); }",
            "/* unclosed </style> .skip547 { font-kerning: none; }",
            ".eof[data-e=\"open { background: url('eof547",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2467-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2467-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2473_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2473_2473;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: light) { @supports (text-wrap-style: balance) { .z\\:135[data-q=\"\u{0181}\u{2699}\"] { border-bottom-color: currentcolor; background: url(\"a\\6b b.svg\"); padding-inline-end: calc(var(--pie, calc(656px + 624px)) * 2); } } }",
            "@container shell412 (min-width: 275rem) { @layer comp412 { :is(.a412, .b412\\:412):where(.c412):has(> .d412) { scroll-margin-inline-end: var(--smie, 122rem); } } }",
            "@font-face { font-family: 'U2473'; src: url('u2473.woff2') format('woff2'); unicode-range: U+0660-066F, U+2699-26A9; }",
            ".bad\\:548[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(154vh + 626px)); }",
            "/* unclosed </style> .skip548 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof548",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2473-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2473-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2479_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2479_2479;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-color-scheme: dark) { @supports (text-wrap-style: balance) { .z\\:136[data-q=\"\u{0183}\u{269a}\"] { border-right-color: currentcolor; background: url(\"a\\6c b.svg\"); margin-block-end: calc(var(--mbe, calc(657px + 625px)) * 2); } } }",
            "@container shell413 (min-width: 276rem) { @layer comp413 { :is(.a413, .b413\\:413):where(.c413):has(> .d413) { scroll-margin-block-end: var(--smbe, 123rem); } } }",
            "@font-face { font-family: 'U2479'; src: url('u2479.woff2') format('woff2'); unicode-range: U+0670-067F, U+269A-26AA; }",
            ".bad\\:549[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(155vh + 627px)); }",
            "/* unclosed </style> .skip549 { ruby-align: start; }",
            ".eof[data-e=\"open { background: url('eof549",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2479-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2479-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2485_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2485_2485;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: more) { @supports (text-wrap-style: pretty) { .z\\:137[data-q=\"\u{0185}\u{269b}\"] { border-left-color: currentcolor; background: url(\"a\\6d b.svg\"); margin-inline-start: calc(var(--mis, calc(658px + 626px)) * 2); } } }",
            "@container shell414 (min-width: 277rem) { @layer comp414 { :is(.a414, .b414\\:414):where(.c414):has(> .d414) { scroll-margin-inline-start: var(--smis, 124rem); } } }",
            "@font-face { font-family: 'U2485'; src: url('u2485.woff2') format('woff2'); unicode-range: U+0680-068F, U+269B-26AB; }",
            ".bad\\:550[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(156vh + 628px)); }",
            "/* unclosed </style> .skip550 { ruby-align: center; }",
            ".eof[data-e=\"open { background: url('eof550",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2485-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2485-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2491_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2491_2491;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (prefers-contrast: less) { @supports (text-wrap-style: balance) { .z\\:138[data-q=\"\u{0187}\u{269c}\"] { border-inline-start-color: currentcolor; background: url(\"a\\6e b.svg\"); padding-inline-start: calc(var(--pis, calc(659px + 627px)) * 2); } } }",
            "@container shell415 (min-width: 278rem) { @layer comp415 { :is(.a415, .b415\\:415):where(.c415):has(> .d415) { scroll-margin-inline-start: var(--smis, 125rem); } } }",
            "@font-face { font-family: 'U2491'; src: url('u2491.woff2') format('woff2'); unicode-range: U+0690-069F, U+269C-26AC; }",
            ".bad\\:551[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(157vh + 629px)); }",
            "/* unclosed </style> .skip551 { ruby-position: over; }",
            ".eof[data-e=\"open { background: url('eof551",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2491-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2491-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2497_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2497_2497;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: balance) { .z\\:139[data-q=\"\u{0189}\u{269d}\"] { border-inline-end-color: currentcolor; background: url(\"a\\6f b.svg\"); padding-inline-end: calc(var(--pie, calc(660px + 628px)) * 2); } } }",
            "@container shell416 (min-width: 279rem) { @layer comp416 { :is(.a416, .b416\\:416):where(.c416):has(> .d416) { scroll-margin-inline-end: var(--smie, 126rem); } } }",
            "@font-face { font-family: 'U2497'; src: url('u2497.woff2') format('woff2'); unicode-range: U+06A0-06AF, U+269D-26AD; }",
            ".bad\\:552[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(158vh + 630px)); }",
            "/* unclosed </style> .skip552 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof552",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2497-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2497-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2503_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2503_2503;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: pretty) { .z\\:140[data-q=\"\u{018b}\u{269e}\"] { border-block-start-color: currentcolor; background: url(\"a\\70 b.svg\"); padding-block-start: calc(var(--pbs, calc(661px + 629px)) * 2); } } }",
            "@container shell417 (min-width: 280rem) { @layer comp417 { :is(.a417, .b417\\:417):where(.c417):has(> .d417) { scroll-margin-block-start: var(--smbs, 127rem); } } }",
            "@font-face { font-family: 'U2503'; src: url('u2503.woff2') format('woff2'); unicode-range: U+06B0-06BF, U+269E-26AE; }",
            ".bad\\:553[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(159vh + 631px)); }",
            "/* unclosed </style> .skip553 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof553",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2503-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2503-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2509_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2509_2509;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:141[data-q=\"\u{018d}\u{269f}\"] { border-block-end-color: currentcolor; background: url(\"a\\71 b.svg\"); padding-block-end: calc(var(--pbe, calc(662px + 630px)) * 2); } } }",
            "@container shell418 (min-width: 281rem) { @layer comp418 { :is(.a418, .b418\\:418):where(.c418):has(> .d418) { scroll-margin-block-end: var(--smbe, 128rem); } } }",
            "@font-face { font-family: 'U2509'; src: url('u2509.woff2') format('woff2'); unicode-range: U+06C0-06CF, U+269F-26AF; }",
            ".bad\\:554[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe, calc(160vh + 632px)); }",
            "/* unclosed </style> .skip554 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof554",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2509-{i} {{ scroll-padding-block-end: calc(var(--spbe, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2509-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2515_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2515_2515;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:147[data-q=\"\u{0193}\u{26a5}\"] { border-inline-end-color: currentcolor; background: url(\"a\\72 b.svg\"); padding-inline-end: calc(var(--pie, calc(668px + 636px)) * 2); } } }",
            "@container shell424 (min-width: 287rem) { @layer comp424 { :is(.a424, .b424\\:424):where(.c424):has(> .d424) { scroll-margin-inline-end: var(--smie, 134rem); } } }",
            "@font-face { font-family: 'U2515'; src: url('u2515.woff2') format('woff2'); unicode-range: U+06D0-06DF, U+26A5-26B5; }",
            ".bad\\:560[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie, calc(166vh + 638px)); }",
            "/* unclosed </style> .skip560 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof560",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2515-{i} {{ scroll-padding-inline-end: calc(var(--spie, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2515-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2521_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2521_2521;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:153[data-q=\"\u{0199}\u{26ab}\"] { border-block-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-block-start: calc(var(--pbs, calc(674px + 642px)) * 2); } } }",
            "@container shell430 (min-width: 293rem) { @layer comp430 { :is(.a430, .b430\\:430):where(.c430):has(> .d430) { scroll-margin-block-start: var(--smbs, 140rem); } } }",
            "@font-face { font-family: 'U2521'; src: url('u2521.woff2') format('woff2'); unicode-range: U+06E0-06EF, U+26AB-26BB; }",
            ".bad\\:566[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs, calc(172vh + 644px)); }",
            "/* unclosed </style> .skip566 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof566",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2521-{i} {{ scroll-padding-block-start: calc(var(--spbs, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2521-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2527_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2527_2527;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:159[data-q=\"\u{019f}\u{26b1}\"] { border-inline-start-color: currentcolor; background: url(\"a\\74 b.svg\"); padding-inline-start: calc(var(--pis, calc(680px + 648px)) * 2); } } }",
            "@container shell436 (min-width: 299rem) { @layer comp436 { :is(.a436, .b436\\:436):where(.c436):has(> .d436) { scroll-margin-inline-start: var(--smis, 146rem); } } }",
            "@font-face { font-family: 'U2527'; src: url('u2527.woff2') format('woff2'); unicode-range: U+06F0-06FF, U+26B1-26C1; }",
            ".bad\\:572[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis, calc(178vh + 650px)); }",
            "/* unclosed </style> .skip572 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof572",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2527-{i} {{ scroll-padding-inline-start: calc(var(--spis, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2527-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2533_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2533_2533;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:165[data-q=\"\u{01a5}\u{26b7}\"] { border-block-end-color: currentcolor; background: url(\"a\\75 b.svg\"); padding-block-end: calc(var(--pbe2, calc(686px + 654px)) * 2); } } }",
            "@container shell442 (min-width: 305rem) { @layer comp442 { :is(.a442, .b442\\:442):where(.c442):has(> .d442) { scroll-margin-block-end: var(--smbe2, 152rem); } } }",
            "@font-face { font-family: 'U2533'; src: url('u2533.woff2') format('woff2'); unicode-range: U+0700-070F, U+26B7-26C7; }",
            ".bad\\:578[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe2, calc(184vh + 656px)); }",
            "/* unclosed </style> .skip578 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof578",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2533-{i} {{ scroll-padding-block-end: calc(var(--spbe2, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2533-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2539_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2539_2539;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:171[data-q=\"\u{01ab}\u{26bd}\"] { border-inline-end-color: currentcolor; background: url(\"a\\76 b.svg\"); padding-inline-end: calc(var(--pie2, calc(692px + 660px)) * 2); } } }",
            "@container shell448 (min-width: 311rem) { @layer comp448 { :is(.a448, .b448\\:448):where(.c448):has(> .d448) { scroll-margin-inline-end: var(--smie2, 158rem); } } }",
            "@font-face { font-family: 'U2539'; src: url('u2539.woff2') format('woff2'); unicode-range: U+0710-071F, U+26BD-26CD; }",
            ".bad\\:584[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie2, calc(190vh + 662px)); }",
            "/* unclosed </style> .skip584 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof584",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2539-{i} {{ scroll-padding-inline-end: calc(var(--spie2, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2539-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2545_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2545_2545;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:177[data-q=\"\u{01b1}\u{26c3}\"] { border-block-start-color: currentcolor; background: url(\"a\\77 b.svg\"); padding-block-start: calc(var(--pbs2, calc(698px + 666px)) * 2); } } }",
            "@container shell454 (min-width: 317rem) { @layer comp454 { :is(.a454, .b454\\:454):where(.c454):has(> .d454) { scroll-margin-block-start: var(--smbs2, 164rem); } } }",
            "@font-face { font-family: 'U2545'; src: url('u2545.woff2') format('woff2'); unicode-range: U+0720-072F, U+26C3-26D3; }",
            ".bad\\:590[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs2, calc(196vh + 668px)); }",
            "/* unclosed </style> .skip590 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof590",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2545-{i} {{ scroll-padding-block-start: calc(var(--spbs2, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2545-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2551_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2551_2551;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:183[data-q=\"\u{01b7}\u{26c9}\"] { border-inline-start-color: currentcolor; background: url(\"a\\78 b.svg\"); padding-inline-start: calc(var(--pis2, calc(704px + 672px)) * 2); } } }",
            "@container shell460 (min-width: 323rem) { @layer comp460 { :is(.a460, .b460\\:460):where(.c460):has(> .d460) { scroll-margin-inline-start: var(--smis2, 170rem); } } }",
            "@font-face { font-family: 'U2551'; src: url('u2551.woff2') format('woff2'); unicode-range: U+0730-073F, U+26C9-26D9; }",
            ".bad\\:596[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis2, calc(202vh + 674px)); }",
            "/* unclosed </style> .skip596 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof596",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2551-{i} {{ scroll-padding-inline-start: calc(var(--spis2, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2551-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2557_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2557_2557;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:189[data-q=\"\u{01bd}\u{26cf}\"] { border-block-end-color: currentcolor; background: url(\"a\\79 b.svg\"); padding-block-end: calc(var(--pbe3, calc(710px + 678px)) * 2); } } }",
            "@container shell466 (min-width: 329rem) { @layer comp466 { :is(.a466, .b466\\:466):where(.c466):has(> .d466) { scroll-margin-block-end: var(--smbe3, 176rem); } } }",
            "@font-face { font-family: 'U2557'; src: url('u2557.woff2') format('woff2'); unicode-range: U+0740-074F, U+26CF-26DF; }",
            ".bad\\:602[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe3, calc(208vh + 680px)); }",
            "/* unclosed </style> .skip602 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof602",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2557-{i} {{ scroll-padding-block-end: calc(var(--spbe3, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2557-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2563_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2563_2563;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:195[data-q=\"\u{01c3}\u{26d5}\"] { border-inline-end-color: currentcolor; background: url(\"a\\7a b.svg\"); padding-inline-end: calc(var(--pie3, calc(716px + 684px)) * 2); } } }",
            "@container shell472 (min-width: 335rem) { @layer comp472 { :is(.a472, .b472\\:472):where(.c472):has(> .d472) { scroll-margin-inline-end: var(--smie3, 182rem); } } }",
            "@font-face { font-family: 'U2563'; src: url('u2563.woff2') format('woff2'); unicode-range: U+0750-075F, U+26D5-26E5; }",
            ".bad\\:608[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie3, calc(214vh + 686px)); }",
            "/* unclosed </style> .skip608 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof608",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2563-{i} {{ scroll-padding-inline-end: calc(var(--spie3, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2563-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2569_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2569_2569;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:201[data-q=\"\u{01c9}\u{26db}\"] { border-block-start-color: currentcolor; background: url(\"a\\71 b.svg\"); padding-block-start: calc(var(--pbs3, calc(722px + 690px)) * 2); } } }",
            "@container shell478 (min-width: 341rem) { @layer comp478 { :is(.a478, .b478\\:478):where(.c478):has(> .d478) { scroll-margin-block-start: var(--smbs3, 188rem); } } }",
            "@font-face { font-family: 'U2569'; src: url('u2569.woff2') format('woff2'); unicode-range: U+0760-076F, U+26DB-26EB; }",
            ".bad\\:614[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs3, calc(220vh + 692px)); }",
            "/* unclosed </style> .skip614 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof614",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2569-{i} {{ scroll-padding-block-start: calc(var(--spbs3, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2569-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2575_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2575_2575;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:207[data-q=\"\u{01cf}\u{26e1}\"] { border-inline-start-color: currentcolor; background: url(\"a\\72 b.svg\"); padding-inline-start: calc(var(--pis3, calc(728px + 696px)) * 2); } } }",
            "@container shell484 (min-width: 347rem) { @layer comp484 { :is(.a484, .b484\\:484):where(.c484):has(> .d484) { scroll-margin-inline-start: var(--smis3, 194rem); } } }",
            "@font-face { font-family: 'U2575'; src: url('u2575.woff2') format('woff2'); unicode-range: U+0770-077F, U+26E1-26F1; }",
            ".bad\\:620[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis3, calc(226vh + 698px)); }",
            "/* unclosed </style> .skip620 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof620",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2575-{i} {{ scroll-padding-inline-start: calc(var(--spis3, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2575-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2581_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2581_2581;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:213[data-q=\"\u{01d5}\u{26e7}\"] { border-block-end-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-block-end: calc(var(--pbe4, calc(734px + 702px)) * 2); } } }",
            "@container shell490 (min-width: 353rem) { @layer comp490 { :is(.a490, .b490\\:490):where(.c490):has(> .d490) { scroll-margin-block-end: var(--smbe4, 200rem); } } }",
            "@font-face { font-family: 'U2581'; src: url('u2581.woff2') format('woff2'); unicode-range: U+0780-078F, U+26E7-26F7; }",
            ".bad\\:626[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe4, calc(232vh + 704px)); }",
            "/* unclosed </style> .skip626 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof626",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2581-{i} {{ scroll-padding-block-end: calc(var(--spbe4, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2581-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2587_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2587_2587;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:219[data-q=\"\u{01db}\u{26ed}\"] { border-inline-end-color: currentcolor; background: url(\"a\\74 b.svg\"); padding-inline-end: calc(var(--pie4, calc(740px + 708px)) * 2); } } }",
            "@container shell496 (min-width: 359rem) { @layer comp496 { :is(.a496, .b496\\:496):where(.c496):has(> .d496) { scroll-margin-inline-end: var(--smie4, 206rem); } } }",
            "@font-face { font-family: 'U2587'; src: url('u2587.woff2') format('woff2'); unicode-range: U+0790-079F, U+26ED-26FD; }",
            ".bad\\:632[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie4, calc(238vh + 710px)); }",
            "/* unclosed </style> .skip632 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof632",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2587-{i} {{ scroll-padding-inline-end: calc(var(--spie4, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2587-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2593_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2593_2593;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:225[data-q=\"\u{01e1}\u{26f3}\"] { border-inline-start-color: currentcolor; background: url(\"a\\75 b.svg\"); padding-inline-start: calc(var(--pis4, calc(746px + 714px)) * 2); } } }",
            "@container shell502 (min-width: 365rem) { @layer comp502 { :is(.a502, .b502\\:502):where(.c502):has(> .d502) { scroll-margin-inline-start: var(--smis4, 212rem); } } }",
            "@font-face { font-family: 'U2593'; src: url('u2593.woff2') format('woff2'); unicode-range: U+07A0-07AF, U+26F3-2703; }",
            ".bad\\:638[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis4, calc(244vh + 716px)); }",
            "/* unclosed </style> .skip638 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof638",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2593-{i} {{ scroll-padding-inline-start: calc(var(--spis4, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2593-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2599_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2599_2599;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:231[data-q=\"\u{01e7}\u{26f9}\"] { border-inline-start-color: currentcolor; background: url(\"a\\76 b.svg\"); padding-inline-start: calc(var(--pis5, calc(752px + 720px)) * 2); } } }",
            "@container shell508 (min-width: 371rem) { @layer comp508 { :is(.a508, .b508\\:508):where(.c508):has(> .d508) { scroll-margin-inline-start: var(--smis5, 218rem); } } }",
            "@font-face { font-family: 'U2599'; src: url('u2599.woff2') format('woff2'); unicode-range: U+07B0-07BF, U+26F9-2709; }",
            ".bad\\:644[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis5, calc(250vh + 722px)); }",
            "/* unclosed </style> .skip644 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof644",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2599-{i} {{ scroll-padding-inline-start: calc(var(--spis5, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2599-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2605_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2605_2605;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:237[data-q=\"\u{01ed}\u{26ff}\"] { border-block-start-color: currentcolor; background: url(\"a\\77 b.svg\"); padding-block-start: calc(var(--pbs5, calc(758px + 726px)) * 2); } } }",
            "@container shell514 (min-width: 377rem) { @layer comp514 { :is(.a514, .b514\\:514):where(.c514):has(> .d514) { scroll-margin-block-start: var(--smbs5, 224rem); } } }",
            "@font-face { font-family: 'U2605'; src: url('u2605.woff2') format('woff2'); unicode-range: U+07C0-07CF, U+26FF-270F; }",
            ".bad\\:650[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs5, calc(256vh + 728px)); }",
            "/* unclosed </style> .skip650 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof650",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2605-{i} {{ scroll-padding-block-start: calc(var(--spbs5, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2605-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2611_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2611_2611;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:243[data-q=\"\u{01f3}\u{2705}\"] { border-inline-end-color: currentcolor; background: url(\"a\\78 b.svg\"); padding-inline-end: calc(var(--pie5, calc(764px + 732px)) * 2); } } }",
            "@container shell520 (min-width: 383rem) { @layer comp520 { :is(.a520, .b520\\:520):where(.c520):has(> .d520) { scroll-margin-inline-end: var(--smie5, 230rem); } } }",
            "@font-face { font-family: 'U2611'; src: url('u2611.woff2') format('woff2'); unicode-range: U+07D0-07DF, U+2705-2715; }",
            ".bad\\:656[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie5, calc(262vh + 734px)); }",
            "/* unclosed </style> .skip656 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof656",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2611-{i} {{ scroll-padding-inline-end: calc(var(--spie5, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2611-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2617_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2617_2617;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:249[data-q=\"\u{01f9}\u{270b}\"] { border-block-end-color: currentcolor; background: url(\"a\\79 b.svg\"); padding-block-end: calc(var(--pbe5, calc(770px + 738px)) * 2); } } }",
            "@container shell526 (min-width: 389rem) { @layer comp526 { :is(.a526, .b526\\:526):where(.c526):has(> .d526) { scroll-margin-block-end: var(--smbe5, 236rem); } } }",
            "@font-face { font-family: 'U2617'; src: url('u2617.woff2') format('woff2'); unicode-range: U+07E0-07EF, U+270B-271B; }",
            ".bad\\:662[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe5, calc(268vh + 740px)); }",
            "/* unclosed </style> .skip662 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof662",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2617-{i} {{ scroll-padding-block-end: calc(var(--spbe5, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2617-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2623_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2623_2623;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:255[data-q=\"\u{01ff}\u{2711}\"] { border-inline-start-color: currentcolor; background: url(\"a\\71 b.svg\"); padding-inline-start: calc(var(--pis6, calc(776px + 744px)) * 2); } } }",
            "@container shell532 (min-width: 395rem) { @layer comp532 { :is(.a532, .b532\\:532):where(.c532):has(> .d532) { scroll-margin-inline-start: var(--smis6, 242rem); } } }",
            "@font-face { font-family: 'U2623'; src: url('u2623.woff2') format('woff2'); unicode-range: U+07F0-07FF, U+2711-2721; }",
            ".bad\\:668[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis6, calc(274vh + 746px)); }",
            "/* unclosed </style> .skip668 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof668",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2623-{i} {{ scroll-padding-inline-start: calc(var(--spis6, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2623-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2629_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2629_2629;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:261[data-q=\"\u{0205}\u{2717}\"] { border-block-start-color: currentcolor; background: url(\"a\\72 b.svg\"); padding-block-start: calc(var(--pbs6, calc(782px + 750px)) * 2); } } }",
            "@container shell538 (min-width: 401rem) { @layer comp538 { :is(.a538, .b538\\:538):where(.c538):has(> .d538) { scroll-margin-block-start: var(--smbs6, 248rem); } } }",
            "@font-face { font-family: 'U2629'; src: url('u2629.woff2') format('woff2'); unicode-range: U+0800-080F, U+2717-2727; }",
            ".bad\\:674[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs6, calc(280vh + 752px)); }",
            "/* unclosed </style> .skip674 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof674",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2629-{i} {{ scroll-padding-block-start: calc(var(--spbs6, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2629-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2635_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2635_2635;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:267[data-q=\"\u{020b}\u{271d}\"] { border-inline-end-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-end: calc(var(--pie6, calc(788px + 756px)) * 2); } } }",
            "@container shell544 (min-width: 407rem) { @layer comp544 { :is(.a544, .b544\\:544):where(.c544):has(> .d544) { scroll-margin-inline-end: var(--smie6, 254rem); } } }",
            "@font-face { font-family: 'U2635'; src: url('u2635.woff2') format('woff2'); unicode-range: U+0810-081F, U+271D-272D; }",
            ".bad\\:680[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie6, calc(286vh + 758px)); }",
            "/* unclosed </style> .skip680 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof680",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2635-{i} {{ scroll-padding-inline-end: calc(var(--spie6, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2635-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2641_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2641_2641;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:273[data-q=\"\u{0211}\u{2723}\"] { border-inline-start-color: currentcolor; background: url(\"a\\74 b.svg\"); padding-inline-start: calc(var(--pis7, calc(794px + 762px)) * 2); } } }",
            "@container shell550 (min-width: 413rem) { @layer comp550 { :is(.a550, .b550\\:550):where(.c550):has(> .d550) { scroll-margin-inline-start: var(--smis7, 260rem); } } }",
            "@font-face { font-family: 'U2641'; src: url('u2641.woff2') format('woff2'); unicode-range: U+0820-082F, U+2723-2733; }",
            ".bad\\:686[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis7, calc(292vh + 764px)); }",
            "/* unclosed </style> .skip686 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof686",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2641-{i} {{ scroll-padding-inline-start: calc(var(--spis7, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2641-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2647_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2647_2647;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:279[data-q=\"\u{0217}\u{2729}\"] { border-inline-end-color: currentcolor; background: url(\"a\\75 b.svg\"); padding-inline-end: calc(var(--pie7, calc(800px + 768px)) * 2); } } }",
            "@container shell556 (min-width: 419rem) { @layer comp556 { :is(.a556, .b556\\:556):where(.c556):has(> .d556) { scroll-margin-inline-end: var(--smie7, 266rem); } } }",
            "@font-face { font-family: 'U2647'; src: url('u2647.woff2') format('woff2'); unicode-range: U+0830-083F, U+2729-2739; }",
            ".bad\\:692[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie7, calc(298vh + 770px)); }",
            "/* unclosed </style> .skip692 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof692",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2647-{i} {{ scroll-padding-inline-end: calc(var(--spie7, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2647-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2653_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2653_2653;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:285[data-q=\"\u{021d}\u{272f}\"] { border-inline-start-color: currentcolor; background: url(\"a\\76 b.svg\"); padding-inline-start: calc(var(--pis7, calc(806px + 774px)) * 2); } } }",
            "@container shell562 (min-width: 425rem) { @layer comp562 { :is(.a562, .b562\\:562):where(.c562):has(> .d562) { scroll-margin-inline-start: var(--smis7, 272rem); } } }",
            "@font-face { font-family: 'U2653'; src: url('u2653.woff2') format('woff2'); unicode-range: U+0840-084F, U+272F-273F; }",
            ".bad\\:698[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis7, calc(304vh + 776px)); }",
            "/* unclosed </style> .skip698 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof698",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2653-{i} {{ scroll-padding-inline-start: calc(var(--spis7, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2653-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2659_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2659_2659;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:291[data-q=\"\u{0223}\u{2735}\"] { border-inline-end-color: currentcolor; background: url(\"a\\77 b.svg\"); padding-inline-end: calc(var(--pie7, calc(812px + 780px)) * 2); } } }",
            "@container shell568 (min-width: 431rem) { @layer comp568 { :is(.a568, .b568\\:568):where(.c568):has(> .d568) { scroll-margin-inline-end: var(--smie7, 278rem); } } }",
            "@font-face { font-family: 'U2659'; src: url('u2659.woff2') format('woff2'); unicode-range: U+0850-085F, U+2735-2745; }",
            ".bad\\:704[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie7, calc(310vh + 782px)); }",
            "/* unclosed </style> .skip704 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof704",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2659-{i} {{ scroll-padding-inline-end: calc(var(--spie7, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2659-{i} {{ font-variant-caps: all-petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2665_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2665_2665;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:297[data-q=\"\u{0229}\u{273b}\"] { border-inline-start-color: currentcolor; background: url(\"a\\78 b.svg\"); padding-inline-start: calc(var(--pis8, calc(818px + 786px)) * 2); } } }",
            "@container shell574 (min-width: 437rem) { @layer comp574 { :is(.a574, .b574\\:574):where(.c574):has(> .d574) { scroll-margin-inline-start: var(--smis8, 284rem); } } }",
            "@font-face { font-family: 'U2665'; src: url('u2665.woff2') format('woff2'); unicode-range: U+0860-086F, U+273B-274B; }",
            ".bad\\:710[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis8, calc(316vh + 788px)); }",
            "/* unclosed </style> .skip710 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof710",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2665-{i} {{ scroll-padding-inline-start: calc(var(--spis8, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2665-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2671_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2671_2671;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: rec2020) { @supports (text-wrap-style: pretty) { .z\\:303[data-q=\"\u{022f}\u{2741}\"] { border-block-end-color: currentcolor; background: url(\"a\\71 b.svg\"); padding-block-end: calc(var(--pbe8, calc(824px + 792px)) * 2); } } }",
            "@container shell580 (min-width: 443rem) { @layer comp580 { :is(.a580, .b580\\:580):where(.c580):has(> .d580) { scroll-margin-block-end: var(--smbe8, 290rem); } } }",
            "@font-face { font-family: 'U2671'; src: url('u2671.woff2') format('woff2'); unicode-range: U+0870-087F, U+2741-2751; }",
            ".bad\\:716[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe8, calc(322vh + 794px)); }",
            "/* unclosed </style> .skip716 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof716",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2671-{i} {{ scroll-padding-block-end: calc(var(--spbe8, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2671-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2677_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2677_2677;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: srgb) { @supports (text-wrap-style: stable) { .z\\:309[data-q=\"\u{0235}\u{2747}\"] { border-inline-end-color: currentcolor; background: url(\"a\\72 b.svg\"); padding-inline-end: calc(var(--pie8, calc(830px + 798px)) * 2); } } }",
            "@container shell586 (min-width: 449rem) { @layer comp586 { :is(.a586, .b586\\:586):where(.c586):has(> .d586) { scroll-margin-inline-end: var(--smie8, 296rem); } } }",
            "@font-face { font-family: 'U2677'; src: url('u2677.woff2') format('woff2'); unicode-range: U+0880-088F, U+2747-2757; }",
            ".bad\\:722[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie8, calc(328vh + 800px)); }",
            "/* unclosed </style> .skip722 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof722",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2677-{i} {{ scroll-padding-inline-end: calc(var(--spie8, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2677-{i} {{ font-variant-caps: small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2683_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2683_2683;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:315[data-q=\"\u{023b}\u{274d}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis9, calc(836px + 804px)) * 2); } } }",
            "@container shell592 (min-width: 455rem) { @layer comp592 { :is(.a592, .b592\\:592):where(.c592):has(> .d592) { scroll-margin-inline-start: var(--smis9, 302rem); } } }",
            "@font-face { font-family: 'U2683'; src: url('u2683.woff2') format('woff2'); unicode-range: U+0890-089F, U+274D-275D; }",
            ".bad\\:728[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis9, calc(334vh + 806px)); }",
            "/* unclosed </style> .skip728 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof728",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2683-{i} {{ scroll-padding-inline-start: calc(var(--spis9, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2683-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2689_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2689_2689;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:321[data-q=\"\u{0241}\u{2753}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis15, calc(842px + 810px)) * 2); } } }",
            "@container shell598 (min-width: 461rem) { @layer comp598 { :is(.a598, .b598\\:598):where(.c598):has(> .d598) { scroll-margin-inline-start: var(--smis15, 308rem); } } }",
            "@font-face { font-family: 'U2689'; src: url('u2689.woff2') format('woff2'); unicode-range: U+0896-08A5, U+2753-2763; }",
            ".bad\\:734[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis15, calc(340vh + 812px)); }",
            "/* unclosed </style> .skip734 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof734",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2689-{i} {{ scroll-padding-inline-start: calc(var(--spis15, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2689-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2695_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2695_2695;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:327[data-q=\"\u{0247}\u{2759}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis21, calc(848px + 816px)) * 2); } } }",
            "@container shell604 (min-width: 467rem) { @layer comp604 { :is(.a604, .b604\\:604):where(.c604):has(> .d604) { scroll-margin-inline-start: var(--smis21, 314rem); } } }",
            "@font-face { font-family: 'U2695'; src: url('u2695.woff2') format('woff2'); unicode-range: U+089C-08AB, U+2759-2769; }",
            ".bad\\:740[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis21, calc(346vh + 818px)); }",
            "/* unclosed </style> .skip740 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof740",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2695-{i} {{ scroll-padding-inline-start: calc(var(--spis21, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2695-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2701_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2701_2701;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:333[data-q=\"\u{024d}\u{275f}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis27, calc(854px + 822px)) * 2); } } }",
            "@container shell610 (min-width: 473rem) { @layer comp610 { :is(.a610, .b610\\:610):where(.c610):has(> .d610) { scroll-margin-inline-start: var(--smis27, 320rem); } } }",
            "@font-face { font-family: 'U2701'; src: url('u2701.woff2') format('woff2'); unicode-range: U+08A2-08B1, U+275F-276F; }",
            ".bad\\:746[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis27, calc(352vh + 824px)); }",
            "/* unclosed </style> .skip746 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof746",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2701-{i} {{ scroll-padding-inline-start: calc(var(--spis27, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2701-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2707_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2707_2707;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:339[data-q=\"\u{0253}\u{2765}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis33, calc(860px + 828px)) * 2); } } }",
            "@container shell616 (min-width: 479rem) { @layer comp616 { :is(.a616, .b616\\:616):where(.c616):has(> .d616) { scroll-margin-inline-start: var(--smis33, 326rem); } } }",
            "@font-face { font-family: 'U2707'; src: url('u2707.woff2') format('woff2'); unicode-range: U+08A8-08B7, U+2765-2775; }",
            ".bad\\:752[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis33, calc(358vh + 830px)); }",
            "/* unclosed </style> .skip752 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof752",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2707-{i} {{ scroll-padding-inline-start: calc(var(--spis33, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2707-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2713_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2713_2713;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:345[data-q=\"\u{0259}\u{276b}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis39, calc(866px + 834px)) * 2); } } }",
            "@container shell622 (min-width: 485rem) { @layer comp622 { :is(.a622, .b622\\:622):where(.c622):has(> .d622) { scroll-margin-inline-start: var(--smis39, 332rem); } } }",
            "@font-face { font-family: 'U2713'; src: url('u2713.woff2') format('woff2'); unicode-range: U+08AE-08BD, U+276B-277B; }",
            ".bad\\:758[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis39, calc(364vh + 836px)); }",
            "/* unclosed </style> .skip758 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof758",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2713-{i} {{ scroll-padding-inline-start: calc(var(--spis39, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2713-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2719_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2719_2719;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:351[data-q=\"\u{025f}\u{2771}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis45, calc(872px + 840px)) * 2); } } }",
            "@container shell628 (min-width: 491rem) { @layer comp628 { :is(.a628, .b628\\:628):where(.c628):has(> .d628) { scroll-margin-inline-start: var(--smis45, 338rem); } } }",
            "@font-face { font-family: 'U2719'; src: url('u2719.woff2') format('woff2'); unicode-range: U+08B4-08C3, U+2771-2781; }",
            ".bad\\:764[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis45, calc(370vh + 842px)); }",
            "/* unclosed </style> .skip764 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof764",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2719-{i} {{ scroll-padding-inline-start: calc(var(--spis45, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2719-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2725_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2725_2725;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:357[data-q=\"\u{0265}\u{2777}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis51, calc(878px + 846px)) * 2); } } }",
            "@container shell634 (min-width: 497rem) { @layer comp634 { :is(.a634, .b634\\:634):where(.c634):has(> .d634) { scroll-margin-inline-start: var(--smis51, 344rem); } } }",
            "@font-face { font-family: 'U2725'; src: url('u2725.woff2') format('woff2'); unicode-range: U+08BA-08C9, U+2777-2787; }",
            ".bad\\:770[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis51, calc(376vh + 848px)); }",
            "/* unclosed </style> .skip770 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof770",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2725-{i} {{ scroll-padding-inline-start: calc(var(--spis51, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2725-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2731_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2731_2731;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:363[data-q=\"\u{026b}\u{277d}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis57, calc(884px + 852px)) * 2); } } }",
            "@container shell640 (min-width: 503rem) { @layer comp640 { :is(.a640, .b640\\:640):where(.c640):has(> .d640) { scroll-margin-inline-start: var(--smis57, 350rem); } } }",
            "@font-face { font-family: 'U2731'; src: url('u2731.woff2') format('woff2'); unicode-range: U+08C0-08CF, U+277D-278D; }",
            ".bad\\:776[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis57, calc(382vh + 854px)); }",
            "/* unclosed </style> .skip776 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof776",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2731-{i} {{ scroll-padding-inline-start: calc(var(--spis57, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2731-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2737_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2737_2737;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:369[data-q=\"\u{0271}\u{2783}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis63, calc(890px + 858px)) * 2); } } }",
            "@container shell646 (min-width: 509rem) { @layer comp646 { :is(.a646, .b646\\:646):where(.c646):has(> .d646) { scroll-margin-inline-start: var(--smis63, 356rem); } } }",
            "@font-face { font-family: 'U2737'; src: url('u2737.woff2') format('woff2'); unicode-range: U+08C6-08D5, U+2783-2793; }",
            ".bad\\:782[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis63, calc(388vh + 860px)); }",
            "/* unclosed </style> .skip782 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof782",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2737-{i} {{ scroll-padding-inline-start: calc(var(--spis63, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2737-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2743_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2743_2743;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:375[data-q=\"\u{0277}\u{2789}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis69, calc(896px + 864px)) * 2); } } }",
            "@container shell652 (min-width: 515rem) { @layer comp652 { :is(.a652, .b652\\:652):where(.c652):has(> .d652) { scroll-margin-inline-start: var(--smis69, 362rem); } } }",
            "@font-face { font-family: 'U2743'; src: url('u2743.woff2') format('woff2'); unicode-range: U+08CC-08DB, U+2789-2799; }",
            ".bad\\:788[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis69, calc(394vh + 866px)); }",
            "/* unclosed </style> .skip788 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof788",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2743-{i} {{ scroll-padding-inline-start: calc(var(--spis69, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2743-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2749_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2749_2749;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:381[data-q=\"\u{027d}\u{278f}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis75, calc(902px + 870px)) * 2); } } }",
            "@container shell658 (min-width: 521rem) { @layer comp658 { :is(.a658, .b658\\:658):where(.c658):has(> .d658) { scroll-margin-inline-start: var(--smis75, 368rem); } } }",
            "@font-face { font-family: 'U2749'; src: url('u2749.woff2') format('woff2'); unicode-range: U+08D2-08E1, U+278F-279F; }",
            ".bad\\:794[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis75, calc(400vh + 872px)); }",
            "/* unclosed </style> .skip794 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof794",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2749-{i} {{ scroll-padding-inline-start: calc(var(--spis75, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2749-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2755_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2755_2755;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:387[data-q=\"\u{0283}\u{2795}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis81, calc(908px + 876px)) * 2); } } }",
            "@container shell664 (min-width: 527rem) { @layer comp664 { :is(.a664, .b664\\:664):where(.c664):has(> .d664) { scroll-margin-inline-start: var(--smis81, 374rem); } } }",
            "@font-face { font-family: 'U2755'; src: url('u2755.woff2') format('woff2'); unicode-range: U+08D8-08E7, U+2795-27A5; }",
            ".bad\\:800[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis81, calc(406vh + 878px)); }",
            "/* unclosed </style> .skip800 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof800",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2755-{i} {{ scroll-padding-inline-start: calc(var(--spis81, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2755-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2761_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2761_2761;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:393[data-q=\"\u{0289}\u{279b}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis87, calc(914px + 882px)) * 2); } } }",
            "@container shell670 (min-width: 533rem) { @layer comp670 { :is(.a670, .b670\\:670):where(.c670):has(> .d670) { scroll-margin-inline-start: var(--smis87, 380rem); } } }",
            "@font-face { font-family: 'U2761'; src: url('u2761.woff2') format('woff2'); unicode-range: U+08DE-08ED, U+279B-27AB; }",
            ".bad\\:806[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis87, calc(412vh + 884px)); }",
            "/* unclosed </style> .skip806 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof806",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2761-{i} {{ scroll-padding-inline-start: calc(var(--spis87, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2761-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2767_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2767_2767;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:399[data-q=\"\u{028f}\u{27a1}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis93, calc(920px + 888px)) * 2); } } }",
            "@container shell676 (min-width: 539rem) { @layer comp676 { :is(.a676, .b676\\:676):where(.c676):has(> .d676) { scroll-margin-inline-start: var(--smis93, 386rem); } } }",
            "@font-face { font-family: 'U2767'; src: url('u2767.woff2') format('woff2'); unicode-range: U+08E4-08F3, U+27A1-27B1; }",
            ".bad\\:812[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis93, calc(418vh + 890px)); }",
            "/* unclosed </style> .skip812 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof812",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2767-{i} {{ scroll-padding-inline-start: calc(var(--spis93, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2767-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2773_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2773_2773;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:405[data-q=\"\u{0295}\u{27a7}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis99, calc(926px + 894px)) * 2); } } }",
            "@container shell682 (min-width: 545rem) { @layer comp682 { :is(.a682, .b682\\:682):where(.c682):has(> .d682) { scroll-margin-inline-start: var(--smis99, 392rem); } } }",
            "@font-face { font-family: 'U2773'; src: url('u2773.woff2') format('woff2'); unicode-range: U+08EA-08F9, U+27A7-27B7; }",
            ".bad\\:818[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis99, calc(424vh + 896px)); }",
            "/* unclosed </style> .skip818 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof818",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2773-{i} {{ scroll-padding-inline-start: calc(var(--spis99, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2773-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2779_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2779_2779;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:411[data-q=\"\u{029b}\u{27ad}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis105, calc(932px + 900px)) * 2); } } }",
            "@container shell688 (min-width: 551rem) { @layer comp688 { :is(.a688, .b688\\:688):where(.c688):has(> .d688) { scroll-margin-inline-start: var(--smis105, 398rem); } } }",
            "@font-face { font-family: 'U2779'; src: url('u2779.woff2') format('woff2'); unicode-range: U+08F0-08FF, U+27AD-27BD; }",
            ".bad\\:824[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis105, calc(430vh + 902px)); }",
            "/* unclosed </style> .skip824 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof824",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2779-{i} {{ scroll-padding-inline-start: calc(var(--spis105, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2779-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2785_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2785_2785;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:417[data-q=\"\u{02a1}\u{27b3}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis111, calc(938px + 906px)) * 2); } } }",
            "@container shell694 (min-width: 557rem) { @layer comp694 { :is(.a694, .b694\\:694):where(.c694):has(> .d694) { scroll-margin-inline-start: var(--smis111, 404rem); } } }",
            "@font-face { font-family: 'U2785'; src: url('u2785.woff2') format('woff2'); unicode-range: U+08F6-0905, U+27B3-27C3; }",
            ".bad\\:830[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis111, calc(436vh + 908px)); }",
            "/* unclosed </style> .skip830 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof830",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2785-{i} {{ scroll-padding-inline-start: calc(var(--spis111, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2785-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2791_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2791_2791;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:423[data-q=\"\u{02a7}\u{27b9}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis117, calc(944px + 912px)) * 2); } } }",
            "@container shell700 (min-width: 563rem) { @layer comp700 { :is(.a700, .b700\\:700):where(.c700):has(> .d700) { scroll-margin-inline-start: var(--smis117, 410rem); } } }",
            "@font-face { font-family: 'U2791'; src: url('u2791.woff2') format('woff2'); unicode-range: U+08FC-090B, U+27B9-27C9; }",
            ".bad\\:836[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis117, calc(442vh + 914px)); }",
            "/* unclosed </style> .skip836 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof836",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2791-{i} {{ scroll-padding-inline-start: calc(var(--spis117, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2791-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2797_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2797_2797;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:429[data-q=\"\u{02ad}\u{27bf}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis123, calc(950px + 918px)) * 2); } } }",
            "@container shell706 (min-width: 569rem) { @layer comp706 { :is(.a706, .b706\\:706):where(.c706):has(> .d706) { scroll-margin-inline-start: var(--smis123, 416rem); } } }",
            "@font-face { font-family: 'U2797'; src: url('u2797.woff2') format('woff2'); unicode-range: U+0902-0911, U+27BF-27CF; }",
            ".bad\\:842[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis123, calc(448vh + 920px)); }",
            "/* unclosed </style> .skip842 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof842",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2797-{i} {{ scroll-padding-inline-start: calc(var(--spis123, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2797-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2803_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2803_2803;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:435[data-q=\"\u{02b3}\u{27c5}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis129, calc(956px + 924px)) * 2); } } }",
            "@container shell712 (min-width: 575rem) { @layer comp712 { :is(.a712, .b712\\:712):where(.c712):has(> .d712) { scroll-margin-inline-start: var(--smis129, 422rem); } } }",
            "@font-face { font-family: 'U2803'; src: url('u2803.woff2') format('woff2'); unicode-range: U+0908-0917, U+27C5-27D5; }",
            ".bad\\:848[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis129, calc(454vh + 926px)); }",
            "/* unclosed </style> .skip848 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof848",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2803-{i} {{ scroll-padding-inline-start: calc(var(--spis129, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2803-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2809_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2809_2809;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:441[data-q=\"\u{02b9}\u{27cb}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis135, calc(962px + 930px)) * 2); } } }",
            "@container shell718 (min-width: 581rem) { @layer comp718 { :is(.a718, .b718\\:718):where(.c718):has(> .d718) { scroll-margin-inline-start: var(--smis135, 428rem); } } }",
            "@font-face { font-family: 'U2809'; src: url('u2809.woff2') format('woff2'); unicode-range: U+090E-091D, U+27CB-27DB; }",
            ".bad\\:854[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis135, calc(460vh + 932px)); }",
            "/* unclosed </style> .skip854 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof854",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2809-{i} {{ scroll-padding-inline-start: calc(var(--spis135, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2809-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2815_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2815_2815;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:447[data-q=\"\u{02bf}\u{27d1}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis141, calc(968px + 936px)) * 2); } } }",
            "@container shell724 (min-width: 587rem) { @layer comp724 { :is(.a724, .b724\\:724):where(.c724):has(> .d724) { scroll-margin-inline-start: var(--smis141, 434rem); } } }",
            "@font-face { font-family: 'U2815'; src: url('u2815.woff2') format('woff2'); unicode-range: U+0914-0923, U+27D1-27E1; }",
            ".bad\\:860[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis141, calc(466vh + 938px)); }",
            "/* unclosed </style> .skip860 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof860",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2815-{i} {{ scroll-padding-inline-start: calc(var(--spis141, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2815-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2821_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2821_2821;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:453[data-q=\"\u{02c5}\u{27d7}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis147, calc(974px + 942px)) * 2); } } }",
            "@container shell730 (min-width: 593rem) { @layer comp730 { :is(.a730, .b730\\:730):where(.c730):has(> .d730) { scroll-margin-inline-start: var(--smis147, 440rem); } } }",
            "@font-face { font-family: 'U2821'; src: url('u2821.woff2') format('woff2'); unicode-range: U+091A-0929, U+27D7-27E7; }",
            ".bad\\:866[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis147, calc(472vh + 944px)); }",
            "/* unclosed </style> .skip866 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof866",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2821-{i} {{ scroll-padding-inline-start: calc(var(--spis147, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2821-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2827_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2827_2827;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:459[data-q=\"\u{02cb}\u{27dd}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis153, calc(980px + 948px)) * 2); } } }",
            "@container shell736 (min-width: 599rem) { @layer comp736 { :is(.a736, .b736\\:736):where(.c736):has(> .d736) { scroll-margin-inline-start: var(--smis153, 446rem); } } }",
            "@font-face { font-family: 'U2827'; src: url('u2827.woff2') format('woff2'); unicode-range: U+0920-092F, U+27DD-27ED; }",
            ".bad\\:872[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis153, calc(478vh + 950px)); }",
            "/* unclosed </style> .skip872 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof872",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2827-{i} {{ scroll-padding-inline-start: calc(var(--spis153, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2827-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2833_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2833_2833;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:465[data-q=\"\u{02d1}\u{27e3}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis159, calc(986px + 954px)) * 2); } } }",
            "@container shell742 (min-width: 605rem) { @layer comp742 { :is(.a742, .b742\\:742):where(.c742):has(> .d742) { scroll-margin-inline-start: var(--smis159, 452rem); } } }",
            "@font-face { font-family: 'U2833'; src: url('u2833.woff2') format('woff2'); unicode-range: U+0926-0935, U+27E3-27F3; }",
            ".bad\\:878[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis159, calc(484vh + 956px)); }",
            "/* unclosed </style> .skip878 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof878",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2833-{i} {{ scroll-padding-inline-start: calc(var(--spis159, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2833-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2839_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2839_2839;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:471[data-q=\"\u{02d7}\u{27e9}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis165, calc(992px + 960px)) * 2); } } }",
            "@container shell748 (min-width: 611rem) { @layer comp748 { :is(.a748, .b748\\:748):where(.c748):has(> .d748) { scroll-margin-inline-start: var(--smis165, 458rem); } } }",
            "@font-face { font-family: 'U2839'; src: url('u2839.woff2') format('woff2'); unicode-range: U+092C-093B, U+27E9-27F9; }",
            ".bad\\:884[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis165, calc(490vh + 962px)); }",
            "/* unclosed </style> .skip884 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof884",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2839-{i} {{ scroll-padding-inline-start: calc(var(--spis165, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2839-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2845_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2845_2845;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:477[data-q=\"\u{02dd}\u{27ef}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis171, calc(998px + 966px)) * 2); } } }",
            "@container shell754 (min-width: 617rem) { @layer comp754 { :is(.a754, .b754\\:754):where(.c754):has(> .d754) { scroll-margin-inline-start: var(--smis171, 464rem); } } }",
            "@font-face { font-family: 'U2845'; src: url('u2845.woff2') format('woff2'); unicode-range: U+0932-0941, U+27EF-27FF; }",
            ".bad\\:890[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis171, calc(496vh + 968px)); }",
            "/* unclosed </style> .skip890 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof890",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2845-{i} {{ scroll-padding-inline-start: calc(var(--spis171, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2845-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2851_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2851_2851;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:483[data-q=\"\u{02e3}\u{27f5}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis177, calc(1004px + 972px)) * 2); } } }",
            "@container shell760 (min-width: 623rem) { @layer comp760 { :is(.a760, .b760\\:760):where(.c760):has(> .d760) { scroll-margin-inline-start: var(--smis177, 470rem); } } }",
            "@font-face { font-family: 'U2851'; src: url('u2851.woff2') format('woff2'); unicode-range: U+0938-0947, U+27F5-2805; }",
            ".bad\\:896[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis177, calc(502vh + 974px)); }",
            "/* unclosed </style> .skip896 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof896",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2851-{i} {{ scroll-padding-inline-start: calc(var(--spis177, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2851-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2857_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2857_2857;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:489[data-q=\"\u{02e9}\u{27fb}\"] { border-inline-start-color: currentcolor; background: url(\"a\\73 b.svg\"); padding-inline-start: calc(var(--pis183, calc(1010px + 978px)) * 2); } } }",
            "@container shell766 (min-width: 629rem) { @layer comp766 { :is(.a766, .b766\\:766):where(.c766):has(> .d766) { scroll-margin-inline-start: var(--smis183, 476rem); } } }",
            "@font-face { font-family: 'U2857'; src: url('u2857.woff2') format('woff2'); unicode-range: U+093E-094D, U+27FB-280B; }",
            ".bad\\:902[title=\"</style>\" i][data-r= { scroll-padding-inline-start: var(--spis183, calc(508vh + 980px)); }",
            "/* unclosed </style> .skip902 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof902",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2857-{i} {{ scroll-padding-inline-start: calc(var(--spis183, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2857-{i} {{ font-variant-caps: titling-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2863_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2863_2863;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:490[data-q=\"\u{02ea}\u{27fc}\"] { border-inline-end-color: currentcolor; background: url(\"a\\74 b.svg\"); padding-inline-end: calc(var(--pie184, calc(1012px + 982px)) * 2); } } }",
            "@container shell767 (min-width: 631rem) { @layer comp767 { :is(.a767, .b767\\:767):where(.c767):has(> .d767) { scroll-margin-inline-end: var(--smie184, 478rem); } } }",
            "@font-face { font-family: 'U2863'; src: url('u2863.woff2') format('woff2'); unicode-range: U+093F-094E, U+27FC-280C; }",
            ".bad\\:903[title=\"</style>\" i][data-r= { scroll-padding-inline-end: var(--spie184, calc(510vh + 984px)); }",
            "/* unclosed </style> .skip903 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof903",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2863-{i} {{ scroll-padding-inline-end: calc(var(--spie184, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2863-{i} {{ font-variant-numeric: tabular-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2869_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2869_2869;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:491[data-q=\"\u{02eb}\u{27fd}\"] { border-block-start-color: currentcolor; background: url(\"a\\75 b.svg\"); padding-block-start: calc(var(--pbs185, calc(1014px + 986px)) * 2); } } }",
            "@container shell768 (min-width: 633rem) { @layer comp768 { :is(.a768, .b768\\:768):where(.c768):has(> .d768) { scroll-margin-block-start: var(--smbs185, 480rem); } } }",
            "@font-face { font-family: 'U2869'; src: url('u2869.woff2') format('woff2'); unicode-range: U+0940-094F, U+27FD-280D; }",
            ".bad\\:904[title=\"</style>\" i][data-r= { scroll-padding-block-start: var(--spbs185, calc(512vh + 988px)); }",
            "/* unclosed </style> .skip904 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof904",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2869-{i} {{ scroll-padding-block-start: calc(var(--spbs185, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2869-{i} {{ font-variant-ligatures: discretionary-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2875_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2875_2875;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:492[data-q=\"\u{02ec}\u{27fe}\"] { border-block-end-color: currentcolor; background: url(\"a\\76 b.svg\"); padding-block-end: calc(var(--pbe186, calc(1016px + 990px)) * 2); } } }",
            "@container shell769 (min-width: 635rem) { @layer comp769 { :is(.a769, .b769\\:769):where(.c769):has(> .d769) { scroll-margin-block-end: var(--smbe186, 482rem); } } }",
            "@font-face { font-family: 'U2875'; src: url('u2875.woff2') format('woff2'); unicode-range: U+0941-0950, U+27FE-280E; }",
            ".bad\\:905[title=\"</style>\" i][data-r= { scroll-padding-block-end: var(--spbe186, calc(514vh + 992px)); }",
            "/* unclosed </style> .skip905 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof905",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2875-{i} {{ scroll-padding-block-end: calc(var(--spbe186, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2875-{i} {{ font-variant-alternates: historical-forms; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2881_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2881_2881;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:493[data-q=\"\u{02ed}\u{27ff}\"] { border-inline-start-color: currentcolor; background: url(\"a\\77 b.svg\"); margin-inline-start: calc(var(--mis187, calc(1018px + 994px)) * 2); } } }",
            "@container shell770 (min-width: 637rem) { @layer comp770 { :is(.a770, .b770\\:770):where(.c770):has(> .d770) { margin-inline-end: var(--mie187, 484rem); } } }",
            "@font-face { font-family: 'U2881'; src: url('u2881.woff2') format('woff2'); unicode-range: U+0942-0951, U+27FF-280F; }",
            ".bad\\:906[title=\"</style>\" i][data-r= { margin-block-start: var(--mbs187, calc(516vh + 996px)); }",
            "/* unclosed </style> .skip906 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof906",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2881-{i} {{ margin-block-end: calc(var(--mbe187, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2881-{i} {{ font-variant-position: sub; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2887_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2887_2887;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:494[data-q=\"\u{02ee}\u{2800}\"] { border-inline-end-color: currentcolor; background: url(\"a\\78 b.svg\"); inset-inline-start: calc(var(--iis188, calc(1020px + 998px)) * 2); } } }",
            "@container shell771 (min-width: 639rem) { @layer comp771 { :is(.a771, .b771\\:771):where(.c771):has(> .d771) { inset-inline-end: var(--iie188, 486rem); } } }",
            "@font-face { font-family: 'U2887'; src: url('u2887.woff2') format('woff2'); unicode-range: U+0943-0952, U+2800-2810; }",
            ".bad\\:907[title=\"</style>\" i][data-r= { inset-block-start: var(--ibs188, calc(518vh + 1000px)); }",
            "/* unclosed </style> .skip907 { text-emphasis-position: over right; }",
            ".eof[data-e=\"open { background: url('eof907",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2887-{i} {{ inset-block-end: calc(var(--ibe188, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2887-{i} {{ font-variant-east-asian: ruby; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2893_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2893_2893;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:495[data-q=\"\u{02ef}\u{2801}\"] { border-block-start-color: currentcolor; background: url(\"a\\79 b.svg\"); border-inline-start-width: calc(var(--bisw189, calc(1022px + 1002px)) * 2); } } }",
            "@container shell772 (min-width: 641rem) { @layer comp772 { :is(.a772, .b772\\:772):where(.c772):has(> .d772) { border-inline-end-width: var(--biew189, 488rem); } } }",
            "@font-face { font-family: 'U2893'; src: url('u2893.woff2') format('woff2'); unicode-range: U+0944-0953, U+2801-2811; }",
            ".bad\\:908[title=\"</style>\" i][data-r= { border-block-start-width: var(--bbsw189, calc(520vh + 1004px)); }",
            "/* unclosed </style> .skip908 { text-emphasis-position: under left; }",
            ".eof[data-e=\"open { background: url('eof908",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2893-{i} {{ border-block-end-width: calc(var(--bbew189, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2893-{i} {{ font-variant-position: super; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2899_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2899_2899;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:496[data-q=\"\u{02f0}\u{2802}\"] { border-block-end-color: currentcolor; background: url(\"a\\7a b.svg\"); border-start-start-radius: calc(var(--bssr190, calc(1024px + 1006px)) * 2); } } }",
            "@container shell773 (min-width: 643rem) { @layer comp773 { :is(.a773, .b773\\:773):where(.c773):has(> .d773) { border-start-end-radius: var(--bser190, 490rem); } } }",
            "@font-face { font-family: 'U2899'; src: url('u2899.woff2') format('woff2'); unicode-range: U+0945-0954, U+2802-2812; }",
            ".bad\\:909[title=\"</style>\" i][data-r= { border-end-start-radius: var(--besr190, calc(522vh + 1008px)); }",
            "/* unclosed </style> .skip909 { text-emphasis-position: under right; }",
            ".eof[data-e=\"open { background: url('eof909",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2899-{i} {{ border-end-end-radius: calc(var(--beer190, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2899-{i} {{ font-variant-ligatures: historical-ligatures; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2905_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2905_2905;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:497[data-q=\"\u{02f1}\u{2803}\"] { border-inline-start-color: currentcolor; background: url(\"a\\61 b.svg\"); inline-size: calc(var(--is191, calc(1026px + 1010px)) * 2); } } }",
            "@container shell774 (min-width: 645rem) { @layer comp774 { :is(.a774, .b774\\:774):where(.c774):has(> .d774) { min-inline-size: var(--mis191, 492rem); } } }",
            "@font-face { font-family: 'U2905'; src: url('u2905.woff2') format('woff2'); unicode-range: U+0946-0955, U+2803-2813; }",
            ".bad\\:910[title=\"</style>\" i][data-r= { block-size: var(--bs191, calc(524vh + 1012px)); }",
            "/* unclosed </style> .skip910 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof910",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2905-{i} {{ min-block-size: calc(var(--mbs191, 0px) + 1rem);")
            } else {
                format!("{r1} {r2} .w2905-{i} {{ font-variant-numeric: oldstyle-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2911_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2911_2911;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:498[data-q=\"\u{02f2}\u{2804}\"] { border-inline-start-color: currentcolor; background: url(\"a\\62 b.svg\"); max-inline-size: calc(var(--mis192, calc(1028px + 1014px)) * 2); } } }",
            "@container shell775 (min-width: 647rem) { @layer comp775 { :is(.a775, .b775\\:775):where(.c775):has(> .d775) { max-block-size: var(--mbs192, 494rem); } } }",
            "@font-face { font-family: 'U2911'; src: url('u2911.woff2') format('woff2'); unicode-range: U+0947-0956, U+2804-2814; }",
            ".bad\\:911[title=\"</style>\" i][data-r= { overflow-inline: var(--oi192, auto); }",
            "/* unclosed </style> .skip911 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof911",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2911-{i} {{ overflow-block: auto;")
            } else {
                format!("{r1} {r2} .w2911-{i} {{ font-variant-caps: all-small-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2917_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2917_2917;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:499[data-q=\"\u{02f3}\u{2805}\"] { border-block-start-color: currentcolor; background: url(\"a\\63 b.svg\"); overscroll-behavior-inline: var(--obi193, contain); } } }",
            "@container shell776 (min-width: 649rem) { @layer comp776 { :is(.a776, .b776\\:776):where(.c776):has(> .d776) { overscroll-behavior-block: var(--obb193, none); } } }",
            "@font-face { font-family: 'U2917'; src: url('u2917.woff2') format('woff2'); unicode-range: U+0948-0957, U+2805-2815; }",
            ".bad\\:912[title=\"</style>\" i][data-r= { contain-intrinsic-inline-size: var(--ciis193, 320px); }",
            "/* unclosed </style> .skip912 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof912",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2917-{i} {{ contain-intrinsic-block-size: 200px;")
            } else {
                format!("{r1} {r2} .w2917-{i} {{ font-variant-caps: petite-caps; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2923_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2923_2923;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:500[data-q=\"\u{02f4}\u{2806}\"] { border-inline-start-color: currentcolor; background: url(\"a\\64 b.svg\"); scroll-snap-align: start end; } } }",
            "@container shell777 (min-width: 651rem) { @layer comp777 { :is(.a777, .b777\\:777):where(.c777):has(> .d777) { scroll-snap-type: x mandatory; } } }",
            "@font-face { font-family: 'U2923'; src: url('u2923.woff2') format('woff2'); unicode-range: U+0949-0958, U+2806-2816; }",
            ".bad\\:913[title=\"</style>\" i][data-r= { scroll-snap-stop: always; }",
            "/* unclosed </style> .skip913 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof913",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2923-{i} {{ touch-action: pan-y;")
            } else {
                format!("{r1} {r2} .w2923-{i} {{ font-variant-numeric: proportional-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2929_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2929_2929;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:501[data-q=\"\u{02f5}\u{2807}\"] { border-block-start-color: currentcolor; background: url(\"a\\65 b.svg\"); text-underline-offset: calc(var(--tuo194, 2px) + 1px); } } }",
            "@container shell778 (min-width: 653rem) { @layer comp778 { :is(.a778, .b778\\:778):where(.c778):has(> .d778) { text-decoration-thickness: var(--tdt194, 2px); } } }",
            "@font-face { font-family: 'U2929'; src: url('u2929.woff2') format('woff2'); unicode-range: U+094A-0959, U+2807-2817; }",
            ".bad\\:914[title=\"</style>\" i][data-r= { paint-order: stroke fill; }",
            "/* unclosed </style> .skip914 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof914",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2929-{i} {{ isolation: isolate;")
            } else {
                format!("{r1} {r2} .w2929-{i} {{ font-variant-caps: unicase; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2935_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2935_2935;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:502[data-q=\"\u{02f6}\u{2808}\"] { border-block-start-color: currentcolor; background: url(\"a\\66 b.svg\"); mix-blend-mode: multiply; } } }",
            "@container shell779 (min-width: 655rem) { @layer comp779 { :is(.a779, .b779\\:779):where(.c779):has(> .d779) { background-blend-mode: screen; } } }",
            "@font-face { font-family: 'U2935'; src: url('u2935.woff2') format('woff2'); unicode-range: U+094B-095A, U+2808-2818; }",
            ".bad\\:915[title=\"</style>\" i][data-r= { shape-outside: circle(50%); }",
            "/* unclosed </style> .skip915 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof915",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2935-{i} {{ clip-path: inset(10% 20%);")
            } else {
                format!("{r1} {r2} .w2935-{i} {{ font-variant-ligatures: contextual; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave2941_selectors_atrules_calc_var_url_unicode_trunc_fuzz() {
        let mut state: u32 = 0x2941_2941;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let rules = [
            "@media (color-gamut: p3) { @supports (text-wrap-style: balance) { .z\\:503[data-q=\"\u{02f7}\u{2809}\"] { border-block-end-color: currentcolor; background: url(\"a\\67 b.svg\"); mask-mode: alpha; } } }",
            "@container shell780 (min-width: 657rem) { @layer comp780 { :is(.a780, .b780\\:780):where(.c780):has(> .d780) { object-fit: cover; } } }",
            "@font-face { font-family: 'U2941'; src: url('u2941.woff2') format('woff2'); unicode-range: U+094C-095B, U+2809-2819; }",
            ".bad\\:916[title=\"</style>\" i][data-r= { object-position: 50% 25%; }",
            "/* unclosed </style> .skip916 { text-emphasis-position: over left; }",
            ".eof[data-e=\"open { background: url('eof916",
        ];
        for i in 0..200 {
            let r1 = rules[(next() as usize) % rules.len()];
            let r2 = rules[(next() as usize) % rules.len()];
            let css = if i % 6 == 0 {
                format!("{r1} .w2941-{i} {{ aspect-ratio: 16 / 9;")
            } else {
                format!("{r1} {r2} .w2941-{i} {{ font-variant-numeric: lining-nums; }}")
            };
            let mut cfg = default_cfg();
            cfg.scope_rem_units = (i & 1) == 0;
            cfg.scope_viewport_units = (i & 2) == 0;
            let out = scope_css_core(&css, cfg);
            assert!(
                !out.css.to_ascii_lowercase().contains("</style"),
                "unescaped </style> leak in iter {i}: {}",
                out.css
            );
            if !r1.starts_with(".eof") && !r1.starts_with("/*") {
                assert!(!out.css.is_empty(), "empty output on iter {i}");
            }
        }
    }
}
