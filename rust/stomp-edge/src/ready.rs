//! Ready-state page capture, Tier 0: no JavaScript runs.
//!
//! The edge parses the page's HTML, inlines its stylesheets through the edge's
//! own egress-checked fetcher, tests a declarative ready predicate against the
//! resulting tree and emits `ENTRY_READY_STATE` (0x0D) + `ENTRY_STATE_HYDRATE`
//! (0x0A) + `ENTRY_DOM_SNAPSHOT` (0x09). Scripts stay in the snapshot and run
//! on the client as usual, so Tier 0 is the "DOM loaded and styled" state.
//! A rule that needs a JS-built element or a JS expression (`ready_expr`) is
//! `Tier::Js` and answers `Fallback::NeedsJs` here; the plain bundle is sent.
//!
//! The capture sees no visitor data: it takes no cookie or request header and
//! rules cannot ask for any. See docs/page-bundle-ready-state.md.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use html5ever::serialize::{serialize, SerializeOpts};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::{local_name, ns, parse_document, Attribute, ParseOpts, QualName};
use markup5ever_rcdom::{Handle, Node, NodeData, RcDom, SerializableHandle};
use sha2::{Digest, Sha256};
use url::Url;

use crate::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher};
use crate::wire::{
    encode_response_frame, fnv1a_64_url, BundleEntry, ENCODING_RAW, ENTRY_DOM_SNAPSHOT,
    ENTRY_READY_STATE, ENTRY_STATE_HYDRATE,
};

/// Largest snapshot HTML a client accepts (matches `READY_MAX_SNAPSHOT_BYTES` in
/// `src/readyStateWire.ts`).
pub const MAX_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STATE_BYTES: usize = 1024 * 1024;
pub const MAX_INPUT_HTML_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_DOM_NODES: usize = 200_000;
pub const MAX_STYLESHEET_BYTES: usize = 1024 * 1024;
pub const MAX_STYLESHEETS: usize = 24;
pub const MAX_INLINE_IMAGE_BYTES: usize = 96 * 1024;
pub const MAX_INLINE_IMAGES: usize = 48;
const READY_STATE_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Static parse, no guest JS.
    Static,
    /// Needs a JS engine (Tier 1, `ready_js`).
    Js,
}

/// One row of the ready-state table. `host` is an exact host or `*.example.com`.
#[derive(Debug, Clone)]
pub struct ReadyRule {
    /// Label carried in the marker and metrics. No URL, no user data.
    pub name: &'static str,
    pub host: &'static str,
    pub path_prefix: &'static str,
    pub tier: Tier,
    /// Selector that must match. Tier 0 supports `tag`, `#id`, `.class`,
    /// `[attr]`, `[attr=value]`, compound and descendant forms, and `,`.
    pub ready_selector: Option<&'static str>,
    /// Guest JS expression that must be truthy (Tier 1 only).
    pub ready_expr: Option<&'static str>,
    /// No subresource fetch in flight and none started for this long.
    pub network_idle_ms: Option<u32>,
    /// Hard deadline for the whole capture.
    pub max_wait_ms: u32,
    /// Ship cookies and storage the page wrote. Off unless a rule needs them.
    pub capture_cookies: bool,
    /// The snapshot holds a single-use secret: never cached, never shared.
    pub single_use: bool,
    /// Client lifetime of the snapshot, and cache lifetime when cacheable.
    pub ttl_ms: u32,
    /// Hosts a capture may fetch from besides the page's own host.
    pub egress_hosts: &'static [&'static str],
}

pub const DEFAULT_RULES: &[ReadyRule] = &[
    ReadyRule {
        name: "discord-login-qr",
        host: "discord.com",
        path_prefix: "/login",
        tier: Tier::Js,
        ready_selector: Some("svg[data-ready-qr], [class*=qrCode] svg"),
        ready_expr: None,
        network_idle_ms: Some(50),
        max_wait_ms: 1500,
        capture_cookies: false,
        single_use: true,
        ttl_ms: 20_000,
        egress_hosts: &["discord.com", "discordapp.com", "discordapp.net"],
    },
    ReadyRule {
        name: "youtube-home",
        host: "www.youtube.com",
        path_prefix: "/",
        tier: Tier::Static,
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 800,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 30_000,
        egress_hosts: &[
            "youtube.com",
            "ytimg.com",
            "ggpht.com",
            "gstatic.com",
            "googleapis.com",
        ],
    },
    ReadyRule {
        name: "google-home",
        host: "www.google.com",
        path_prefix: "/",
        tier: Tier::Static,
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 800,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 30_000,
        egress_hosts: &["google.com", "gstatic.com", "googleapis.com"],
    },
    ReadyRule {
        name: "reddit-home",
        host: "www.reddit.com",
        path_prefix: "/",
        tier: Tier::Static,
        // Require real Reddit feed shell so anti-bot js_challenge pages fall back untouched.
        ready_selector: Some("shreddit-app"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 800,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 30_000,
        egress_hosts: &[
            "reddit.com",
            "redditstatic.com",
            "redditmedia.com",
            "redd.it",
        ],
    },
    ReadyRule {
        name: "fracital-ad-frame",
        host: "fracit.al",
        path_prefix: "/_/v",
        tier: Tier::Static,
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 800,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 15_000,
        egress_hosts: &[
            "fracit.al",
            "rev.iq",
            "doubleclick.net",
            "googlesyndication.com",
            "2mdn.net",
        ],
    },
    ReadyRule {
        name: "duckduckgo-home",
        host: "*.duckduckgo.com",
        path_prefix: "/",
        tier: Tier::Static,
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 250,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 30_000,
        egress_hosts: &[
            "duckduckgo.com",
            "external-content.duckduckgo.com",
            "links.duckduckgo.com",
        ],
    },
    ReadyRule {
        name: "static-dom-loaded",
        host: "*.static.example",
        path_prefix: "/",
        tier: Tier::Static,
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 800,
        capture_cookies: false,
        single_use: false,
        ttl_ms: 300_000,
        egress_hosts: &[],
    },
];

pub static GENERAL_FAST_INLINE_RULE: ReadyRule = ReadyRule {
    name: "general-fast-inline",
    host: "*",
    path_prefix: "/",
    tier: Tier::Static,
    ready_selector: Some("body"),
    ready_expr: None,
    network_idle_ms: Some(0),
    max_wait_ms: 250,
    capture_cookies: false,
    single_use: false,
    ttl_ms: 15_000,
    egress_hosts: &[],
};

pub fn general_ready_rule(raw_url: &str) -> Option<&'static ReadyRule> {
    let u = Url::parse(raw_url).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    Some(&GENERAL_FAST_INLINE_RULE)
}

pub fn host_matches(pattern: &str, host: &str) -> bool {
    let p = pattern.to_ascii_lowercase();
    let h = host.to_ascii_lowercase();
    match p.strip_prefix("*.") {
        Some(base) => h == base || h.ends_with(&format!(".{base}")),
        None => h == p,
    }
}

pub fn match_rule<'a>(rules: &'a [ReadyRule], raw_url: &str) -> Option<&'a ReadyRule> {
    let u = Url::parse(raw_url).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    let host = u.host_str()?;
    rules
        .iter()
        .find(|r| host_matches(r.host, host) && u.path().starts_with(r.path_prefix))
}

/// Exact-root matching for bundler ready rules: a rule with `path_prefix == "/"`
/// matches only `/` (or empty path) so subpaths such as `/watch` or `/search`
/// continue streaming plain HTML without homepage shells.
pub fn match_exact_ready_rule<'a>(rules: &'a [ReadyRule], raw_url: &str) -> Option<&'a ReadyRule> {
    let u = Url::parse(raw_url).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    let host = u.host_str()?;
    let path = u.path();
    rules.iter().find(|r| {
        if !host_matches(r.host, host) {
            return false;
        }
        if r.path_prefix == "/" {
            path.is_empty() || path == "/"
        } else {
            path.starts_with(r.path_prefix)
        }
    })
}

// ---------------------------------------------------------------------------
// Egress guard
// ---------------------------------------------------------------------------

/// Host allowlist in front of any `Fetcher`: the page's own host plus the
/// rule's `egress_hosts`. The wrapped fetcher still checks the resolved IP at
/// connect time, which this layer cannot do.
pub struct GuardedFetcher<'a> {
    pub inner: &'a dyn Fetcher,
    pub page_host: String,
    pub allowed: &'static [&'static str],
}

impl GuardedFetcher<'_> {
    pub fn allows(&self, raw: &str) -> bool {
        let Ok(u) = Url::parse(raw) else { return false };
        if u.scheme() != "https" && u.scheme() != "http" {
            return false;
        }
        if !u.username().is_empty() || u.password().is_some() {
            return false;
        }
        let Some(h) = u.host_str() else { return false };
        h.eq_ignore_ascii_case(&self.page_host) || self.allowed.iter().any(|a| host_matches(a, h))
    }
}

impl Fetcher for GuardedFetcher<'_> {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        if !self.allows(&req.url) {
            return Err(FetchError::EgressBlocked(format!(
                "host not in ready rule allowlist: {}",
                req.url
            )));
        }
        let resp = self.inner.fetch(req)?;
        // A redirect may have left the allowlist.
        if !self.allows(&resp.final_url) {
            return Err(FetchError::EgressBlocked("redirect left allowlist".into()));
        }
        Ok(resp)
    }
}

// ---------------------------------------------------------------------------
// Keys and cache policy
// ---------------------------------------------------------------------------

pub fn viewport_class(width: u32) -> &'static str {
    match width {
        0..=599 => "phone",
        600..=1023 => "tablet",
        _ => "desktop",
    }
}

pub fn ua_class(ua: &str) -> &'static str {
    let l = ua.to_ascii_lowercase();
    if l.contains("firefox/") {
        "gecko"
    } else if l.contains("chrome/") || l.contains("chromium/") || l.contains("edg/") {
        "chromium"
    } else if l.contains("safari/") {
        "webkit"
    } else {
        "other"
    }
}

pub fn color_scheme_class(color_scheme: &str) -> &'static str {
    let l = color_scheme.trim().to_ascii_lowercase();
    if l == "dark" {
        "dark"
    } else if l == "light" {
        "light"
    } else {
        "auto"
    }
}

/// Cache key of a ready snapshot. The inputs are the whole signature on
/// purpose: no cookie, header, token or client address can reach the key.
/// The fragment and userinfo are dropped; the query string picks the page and
/// stays. Includes `color_scheme` so dark and light ready caches never collide.
pub fn cache_key(
    rule: &ReadyRule,
    url: &str,
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
) -> String {
    let mut u = match Url::parse(url) {
        Ok(u) => u,
        Err(_) => return format!("rs2|{}|invalid", rule.name),
    };
    u.set_fragment(None);
    let _ = u.set_username("");
    let _ = u.set_password(None);
    format!(
        "rs2|{}|{}|{}|{}|{}",
        rule.name,
        viewport_class(viewport_width),
        ua_class(user_agent),
        color_scheme_class(color_scheme),
        u.as_str()
    )
}

const AUTH_KEY_WORDS: &[&str] = &[
    "token", "auth", "session", "secret", "password", "nonce", "jwt", "login",
];

pub fn looks_like_auth_key(key: &str) -> bool {
    let l = key.to_ascii_lowercase();
    AUTH_KEY_WORDS.iter().any(|w| l.contains(w))
}

// ---------------------------------------------------------------------------
// Outcome types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fallback {
    /// The rule needs a JS engine this tier does not have.
    NeedsJs,
    /// The deadline passed before the predicate held or the stylesheets landed.
    Deadline,
    /// The predicate did not hold on the finished tree.
    PredicateNotMet,
    InputTooLarge,
    SnapshotTooLarge,
    TooManyNodes,
    Unsupported(String),
}

#[derive(Debug, Clone)]
pub struct ReadyMeta {
    pub rule: &'static str,
    pub fired_by: Vec<&'static str>,
    pub elapsed_ms: u32,
    pub node_count: u32,
    pub single_use: bool,
    pub captured_at_ms: u64,
    pub ttl_ms: u32,
    pub digest_hex: String,
}

#[derive(Debug, Clone)]
pub struct ReadyBundle {
    pub meta: ReadyMeta,
    pub snapshot_json: Vec<u8>,
    pub state_json: Vec<u8>,
    pub ready_json: Vec<u8>,
    pub cacheable: bool,
    pub cache_key: String,
    pub stylesheets_inlined: u32,
}

#[derive(Debug, Clone)]
pub enum CaptureOutcome {
    Ready(Box<ReadyBundle>),
    Fallback { reason: Fallback, elapsed_ms: u32 },
}

pub struct CaptureInput<'a> {
    pub url: &'a str,
    pub html: &'a [u8],
    pub rule: &'a ReadyRule,
    pub fetcher: &'a dyn Fetcher,
    pub viewport_width: u32,
    pub user_agent: &'a str,
    pub now_ms: u64,
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

fn attr_of(node: &Handle, name: &str) -> Option<String> {
    if let NodeData::Element { attrs, .. } = &node.data {
        return attrs
            .borrow()
            .iter()
            .find(|a| &*a.name.local == name)
            .map(|a| a.value.to_string());
    }
    None
}

fn tag_of(node: &Handle) -> Option<String> {
    if let NodeData::Element { name, .. } = &node.data {
        return Some(name.local.to_string());
    }
    None
}

fn walk(node: &Handle, f: &mut dyn FnMut(&Handle)) {
    f(node);
    for c in node.children.borrow().iter() {
        walk(c, f);
    }
}

fn parent_of(node: &Handle) -> Option<Handle> {
    let weak = node.parent.take();
    let p = weak.as_ref().and_then(|w| w.upgrade());
    node.parent.set(weak);
    p
}

fn text_content(node: &Handle) -> String {
    let mut out = String::new();
    walk(node, &mut |n| {
        if let NodeData::Text { contents } = &n.data {
            out.push_str(&contents.borrow());
        }
    });
    out
}

// ---------------------------------------------------------------------------
// Tier 0 selector matcher
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
struct Compound {
    tag: Option<String>,
    id: Option<String>,
    classes: Vec<String>,
    /// (name, op, value): op is None for presence, '=' exact, '*' substring.
    attrs: Vec<(String, Option<char>, String)>,
}

fn parse_compound(s: &str) -> Option<Compound> {
    let mut c = Compound::default();
    let b: Vec<char> = s.chars().collect();
    let mut i = 0;
    let ident = |i: &mut usize| -> String {
        let st = *i;
        while *i < b.len() && (b[*i].is_alphanumeric() || b[*i] == '-' || b[*i] == '_') {
            *i += 1;
        }
        b[st..*i].iter().collect()
    };
    while i < b.len() {
        match b[i] {
            '*' => i += 1,
            '#' => {
                i += 1;
                c.id = Some(ident(&mut i));
            }
            '.' => {
                i += 1;
                c.classes.push(ident(&mut i));
            }
            '[' => {
                i += 1;
                let name = ident(&mut i);
                let mut op = None;
                let mut val = String::new();
                if i < b.len() && (b[i] == '=' || (b[i] == '*' && b.get(i + 1) == Some(&'='))) {
                    op = Some(if b[i] == '*' { '*' } else { '=' });
                    i += if b[i] == '*' { 2 } else { 1 };
                    let quote = b.get(i).copied().filter(|q| *q == '"' || *q == '\'');
                    if quote.is_some() {
                        i += 1;
                    }
                    while i < b.len() && Some(b[i]) != quote && (quote.is_some() || b[i] != ']') {
                        val.push(b[i]);
                        i += 1;
                    }
                    if quote.is_some() {
                        i += 1;
                    }
                }
                if b.get(i) != Some(&']') {
                    return None;
                }
                i += 1;
                c.attrs.push((name, op, val));
            }
            ch if ch.is_alphabetic() => c.tag = Some(ident(&mut i).to_ascii_lowercase()),
            _ => return None,
        }
    }
    Some(c)
}

fn compound_matches(c: &Compound, n: &Handle) -> bool {
    let Some(tag) = tag_of(n) else { return false };
    if let Some(t) = &c.tag {
        if &tag != t {
            return false;
        }
    }
    if let Some(id) = &c.id {
        if attr_of(n, "id").as_deref() != Some(id.as_str()) {
            return false;
        }
    }
    if !c.classes.is_empty() {
        let cls = attr_of(n, "class").unwrap_or_default();
        let have: HashSet<&str> = cls.split_ascii_whitespace().collect();
        if !c.classes.iter().all(|k| have.contains(k.as_str())) {
            return false;
        }
    }
    for (name, op, val) in &c.attrs {
        let Some(v) = attr_of(n, name) else {
            return false;
        };
        match op {
            Some('=') if &v != val => return false,
            Some('*') if !v.contains(val.as_str()) => return false,
            _ => {}
        }
    }
    true
}

/// Does `selector` match any element under `root`? An unparseable selector
/// matches nothing, so a typo in a rule falls back to the plain bundle.
pub fn selector_matches(root: &Handle, selector: &str) -> bool {
    for group in selector.split(',') {
        // Split on whitespace outside brackets: descendant combinators only.
        let mut parts: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut depth = 0;
        for ch in group.trim().chars() {
            match ch {
                '[' => {
                    depth += 1;
                    cur.push(ch);
                }
                ']' => {
                    depth -= 1;
                    cur.push(ch);
                }
                c if c.is_whitespace() && depth == 0 => {
                    if !cur.is_empty() {
                        parts.push(std::mem::take(&mut cur));
                    }
                }
                c => cur.push(c),
            }
        }
        if !cur.is_empty() {
            parts.push(cur);
        }
        let compounds: Option<Vec<Compound>> = parts.iter().map(|p| parse_compound(p)).collect();
        let Some(compounds) = compounds else { continue };
        if compounds.is_empty() {
            continue;
        }
        let mut found = false;
        walk(root, &mut |n| {
            if found || !compound_matches(compounds.last().unwrap(), n) {
                return;
            }
            // Walk ancestors for the remaining compounds, right to left.
            let mut idx = compounds.len() - 1;
            let mut cur = parent_of(n);
            while idx > 0 {
                let Some(node) = cur else { return };
                if compound_matches(&compounds[idx - 1], &node) {
                    idx -= 1;
                }
                cur = parent_of(&node);
            }
            found = true;
        });
        if found {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Sanitizing
// ---------------------------------------------------------------------------

fn is_script_url(v: &str) -> bool {
    let compact: String = v
        .chars()
        .filter(|c| !c.is_ascii_control() && !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    compact.starts_with("javascript:") || compact.starts_with("vbscript:")
}

const URL_ATTRS: &[&str] = &["href", "src", "action", "formaction", "xlink:href", "poster"];

/// Mirror of what `ViewportHost` refuses on a SET_ATTR mutation: `srcdoc` is
/// dropped and a `javascript:` or `vbscript:` URL becomes `data:,`.
fn sanitize_tree(root: &Handle) -> u32 {
    let mut nodes = 0u32;
    walk(root, &mut |n| {
        nodes += 1;
        if let NodeData::Element { attrs, .. } = &n.data {
            let mut a = attrs.borrow_mut();
            a.retain(|at| &*at.name.local != "srcdoc");
            for at in a.iter_mut() {
                let name: &str = &at.name.local;
                if URL_ATTRS.contains(&name) && is_script_url(&at.value) {
                    at.value = StrTendril::from("data:,");
                }
            }
        }
    });
    nodes
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

fn is_css_fn_boundary(bytes: &[u8], i: usize) -> bool {
    i == 0
        || !(bytes[i - 1].is_ascii_alphanumeric()
            || bytes[i - 1] == b'-'
            || bytes[i - 1] == b'_')
}

fn resolve_css_ref(base: &Url, raw: &str) -> Option<String> {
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
    let resolved = base.join(trimmed).ok()?;
    match resolved.scheme() {
        "http" | "https" => Some(resolved.into()),
        _ => None,
    }
}

fn parse_css_url_call(css: &str, after_open: usize) -> Option<(String, usize)> {
    let bytes = css.as_bytes();
    let mut i = after_open;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b'"' || bytes[i] == b'\'' {
        let q = bytes[i];
        i += 1;
        let start = i;
        while i < bytes.len() && bytes[i] != q {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
            } else {
                i += 1;
            }
        }
        if i >= bytes.len() {
            return None;
        }
        let raw = css[start..i].to_owned();
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b')' {
            Some((raw, i + 1))
        } else {
            None
        }
    } else {
        let start = i;
        while i < bytes.len() && bytes[i] != b')' {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let raw = css[start..i].trim().to_owned();
        Some((raw, i + 1))
    }
}

/// Rewrite relative `url(...)` paths inside an inlined stylesheet against `base_url`
/// so relative backgrounds, icons, and fonts resolve cleanly inside `<style data-ready-src>`.
pub fn absolutize_css_urls(css: &str, base_url: &str) -> String {
    let Ok(base) = Url::parse(base_url) else {
        return css.to_owned();
    };
    let bytes = css.as_bytes();
    let mut out = String::with_capacity(css.len() + 64);
    let mut i = 0usize;
    let mut last_copied = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if b == b'"' || b == b'\'' {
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
        if i + 4 <= bytes.len()
            && bytes[i..i + 4].eq_ignore_ascii_case(b"url(")
            && is_css_fn_boundary(bytes, i)
        {
            if let Some((raw_arg, end_idx)) = parse_css_url_call(css, i + 4) {
                if let Some(resolved) = resolve_css_ref(&base, &raw_arg) {
                    out.push_str(&css[last_copied..i]);
                    out.push_str("url(\"");
                    for ch in resolved.chars() {
                        if ch == '"' || ch == '\\' {
                            out.push('\\');
                        }
                        out.push(ch);
                    }
                    out.push_str("\")");
                    last_copied = end_idx;
                    i = end_idx;
                    continue;
                }
            }
        }
        i += 1;
    }

    if last_copied == 0 {
        return css.to_owned();
    }
    out.push_str(&css[last_copied..]);
    out
}

fn new_style_node(css: &str, src: &str) -> Handle {
    let name = QualName::new(None, ns!(html), local_name!("style"));
    let attrs = vec![Attribute {
        name: QualName::new(None, ns!(), "data-ready-src".into()),
        value: StrTendril::from(src),
    }];
    let node = Node::new(NodeData::Element {
        name,
        attrs: RefCell::new(attrs),
        template_contents: RefCell::new(None),
        mathml_annotation_xml_integration_point: false,
    });
    let absolutized = absolutize_css_urls(css, src);
    // A literal "</style" in the sheet would end the element early.
    let safe = absolutized
        .replace("</style", "<\\/style")
        .replace("</STYLE", "<\\/STYLE");
    let text = Node::new(NodeData::Text {
        contents: RefCell::new(StrTendril::from(safe)),
    });
    text.parent.set(Some(Rc::downgrade(&node)));
    node.children.borrow_mut().push(text);
    node
}

fn replace_child(parent: &Handle, old: &Handle, new: Handle) {
    let mut kids = parent.children.borrow_mut();
    if let Some(pos) = kids.iter().position(|k| Rc::ptr_eq(k, old)) {
        new.parent.set(Some(Rc::downgrade(parent)));
        old.parent.set(None);
        kids[pos] = new;
    }
}

fn json_str(out: &mut Vec<u8>, s: &str) {
    out.push(b'"');
    for ch in s.chars() {
        match ch {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            c if (c as u32) < 0x20 => {
                out.extend_from_slice(format!("\\u{:04x}", c as u32).as_bytes())
            }
            c => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
    }
    out.push(b'"');
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `SHA-256(snapshot || 0x00 || state)`, the digest `verifyReadyBundle` checks.
pub fn bundle_digest(snapshot: &[u8], state: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(snapshot);
    h.update([0u8]);
    h.update(state);
    hex(&h.finalize())
}

fn elapsed_ms(start: Instant) -> u32 {
    start.elapsed().as_millis().min(u32::MAX as u128) as u32
}

pub fn capture_tier0(input: &CaptureInput<'_>) -> CaptureOutcome {
    let start = Instant::now();
    let deadline = start + Duration::from_millis(input.rule.max_wait_ms as u64);
    let fb = |reason: Fallback| CaptureOutcome::Fallback {
        reason,
        elapsed_ms: elapsed_ms(start),
    };

    if input.rule.tier == Tier::Js || input.rule.ready_expr.is_some() {
        return fb(Fallback::NeedsJs);
    }
    if input.html.len() > MAX_INPUT_HTML_BYTES {
        return fb(Fallback::InputTooLarge);
    }
    let Ok(page) = Url::parse(input.url) else {
        return fb(Fallback::Unsupported("bad url".into()));
    };
    let page_host = page.host_str().unwrap_or("").to_string();

    let dom = parse_document(RcDom::default(), ParseOpts::default())
        .from_utf8()
        .one(input.html);
    let root = dom.document.clone();

    let mut nodes = 0usize;
    walk(&root, &mut |_| nodes += 1);
    if nodes > MAX_DOM_NODES {
        return fb(Fallback::TooManyNodes);
    }

    // Inline stylesheets through the guarded fetcher, in document order.
    let guarded = GuardedFetcher {
        inner: input.fetcher,
        page_host,
        allowed: input.rule.egress_hosts,
    };
    let mut links: Vec<Handle> = Vec::new();
    walk(&root, &mut |n| {
        if tag_of(n).as_deref() == Some("link")
            && attr_of(n, "rel")
                .map(|r| r.to_ascii_lowercase().split_ascii_whitespace().any(|t| t == "stylesheet"))
                .unwrap_or(false)
            && attr_of(n, "href").is_some()
        {
            links.push(n.clone());
        }
    });
    let mut inlined = 0u32;
    for link in links.iter().take(MAX_STYLESHEETS) {
        if Instant::now() >= deadline {
            return fb(Fallback::Deadline);
        }
        let href = attr_of(link, "href").unwrap_or_default();
        let Ok(abs) = page.join(&href) else { continue };
        let req = FetchRequest {
            url: abs.to_string(),
            method: "GET".into(),
            // No Cookie, Authorization or visitor headers ever.
            headers: vec![("Accept".into(), "text/css,*/*;q=0.1".into())],
            body: Vec::new(),
        };
        let Ok(resp) = guarded.fetch(&req) else {
            // A sheet that cannot be had stays a link; the client loads it.
            continue;
        };
        if !(200..300).contains(&resp.status)
            || resp.body.len() > MAX_STYLESHEET_BYTES
            || resp.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
        {
            continue;
        }
        let css = String::from_utf8_lossy(&resp.body).into_owned();
        let base_src = if resp.final_url.is_empty() {
            abs.as_str()
        } else {
            resp.final_url.as_str()
        };
        if let Some(parent) = parent_of(link) {
            replace_child(&parent, link, new_style_node(&css, base_src));
            inlined += 1;
        }
    }
    if Instant::now() >= deadline {
        return fb(Fallback::Deadline);
    }

    finalize_tree_bundle(
        root,
        input.rule,
        input.url,
        input.viewport_width,
        input.user_agent,
        "",
        input.now_ms,
        inlined,
        start,
    )
}

fn resolve_attr_url(page: &Url, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("data:")
        || trimmed.starts_with("blob:")
        || is_script_url(trimmed)
    {
        return None;
    }
    page.join(trimmed).ok().map(|u| u.to_string())
}

fn image_data_uri(content_type: &str, bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_INLINE_IMAGE_BYTES {
        return None;
    }
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return None;
    }
    Some(format!("data:{mime};base64,{}", B64.encode(bytes)))
}

fn inject_after_body_open(html: &[u8], snippet: &str) -> Vec<u8> {
    let raw = String::from_utf8_lossy(html);
    if let Some(pos) = raw.find("<body>") {
        let idx = pos + 6;
        let mut out = String::with_capacity(raw.len() + snippet.len());
        out.push_str(&raw[..idx]);
        out.push_str(snippet);
        out.push_str(&raw[idx..]);
        return out.into_bytes();
    }
    if let Some(pos) = raw.find("<body ") {
        if let Some(gt) = raw[pos..].find('>') {
            let idx = pos + gt + 1;
            let mut out = String::with_capacity(raw.len() + snippet.len());
            out.push_str(&raw[..idx]);
            out.push_str(snippet);
            out.push_str(&raw[idx..]);
            return out.into_bytes();
        }
    }
    let mut out = raw.into_owned();
    out.push_str(snippet);
    out.into_bytes()
}

fn inject_youtube_ready_shell(html: &[u8]) -> Vec<u8> {
    if String::from_utf8_lossy(html).contains("stomp-yt-ready-shell") {
        return html.to_vec();
    }
    let shell = r##"<style id="stomp-yt-ready-css">
#stomp-yt-ready-shell{position:fixed;inset:0;z-index:2147482000;background:#ffffff;color:#0f0f0f;font-family:Roboto,Arial,sans-serif;pointer-events:none}
html[dark] #stomp-yt-ready-shell{background:#0f0f0f;color:#f1f1f1}
@media(prefers-color-scheme:dark){#stomp-yt-ready-shell{background:#0f0f0f;color:#f1f1f1}}
#stomp-yt-ready-bar{height:56px;padding:0 16px;display:flex;align-items:center;justify-content:space-between}
#stomp-yt-ready-left{display:flex;align-items:center;gap:18px}
#stomp-yt-ready-guide{position:fixed;top:56px;left:0;width:72px;bottom:0;display:flex;flex-direction:column;align-items:center;gap:14px;padding-top:12px}
.stomp-yt-nav{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:10px;opacity:.88}
#stomp-yt-ready-search{width:min(540px,46vw);height:40px;border-radius:20px;border:1px solid rgba(128,128,128,.35)}
#stomp-yt-ready-grid{margin:72px 24px 0 92px;display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:16px}
.stomp-yt-card{display:flex;flex-direction:column;gap:10px}
.stomp-yt-thumb{width:100%;aspect-ratio:16/9;border-radius:12px;background:rgba(128,128,128,.16)}
.stomp-yt-line{height:14px;border-radius:6px;background:rgba(128,128,128,.16)}
.stomp-yt-line.short{width:62%}
</style>
<div id="stomp-yt-ready-shell" data-yt-ready-shell="1" aria-hidden="true">
  <div id="stomp-yt-ready-bar">
    <div id="stomp-yt-ready-left">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M21 6H3V5h18v1zm0 5H3v1h18v-1zm0 6H3v1h18v-1z"/></svg>
      <svg viewBox="0 0 90 20" width="90" height="20" role="img" aria-label="YouTube" data-ready-logo="youtube"><g><path d="M27.973 3.123A3.578 3.578 0 0 0 25.464.597C23.252 0 14.379 0 14.379 0S5.506 0 3.293.597A3.578 3.578 0 0 0 .784 3.123C.19 5.35.19 10 .19 10s0 4.65.594 6.877a3.578 3.578 0 0 0 2.509 2.526C5.506 20 14.379 20 14.379 20s8.873 0 11.085-.597a3.578 3.578 0 0 0 2.509-2.526C28.567 14.65 28.567 10 28.567 10s0-4.65-.594-6.877z" fill="#FF0000"/><path d="M11.425 14.285 18.848 10l-7.423-4.285v8.57z" fill="#FFFFFF"/><path d="M34.602 13.004 31.37 1.418h2.815l1.132 5.252c.285 1.295.495 2.398.627 3.314h.076c.104-.65.314-1.744.628-3.295l1.17-5.27h2.814L37.36 13.003v5.565h-2.758v-5.565zM41.36 16.43c-.645-.433-1.084-1.06-1.312-1.884-.229-.823-.342-1.884-.342-3.185v-1.825c0-1.34.132-2.426.39-3.26.256-.834.721-1.462 1.387-1.884.666-.423 1.541-.634 2.625-.634 1.046 0 1.884.211 2.521.644.637.433 1.084 1.06 1.331 1.884.248.823.372 1.903.372 3.231v1.825c0 1.302-.114 2.372-.352 3.195-.238.824-.685 1.452-1.331 1.884-.647.433-1.503.65-2.578.65-1.103 0-1.978-.217-2.625-.65zm3.748-1.903c.152-.433.228-1.142.228-2.12V8.423c0-.968-.076-1.668-.228-2.1-.152-.433-.447-.649-.875-.649-.418 0-.704.216-.856.649-.152.432-.228 1.132-.228 2.1v3.984c0 .978.076 1.687.228 2.12.152.433.438.649.856.649.428 0 .723-.216.875-.649z" fill="currentColor"/></g></svg>
    </div>
    <div id="stomp-yt-ready-search"></div>
    <div style="width:96px"></div>
  </div>
  <nav id="stomp-yt-ready-guide">
    <div class="stomp-yt-nav"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M12 3 4 9v12h5v-7h6v7h5V9z"/></svg><span>Home</span></div>
    <div class="stomp-yt-nav"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M10 14.65v-5.3L15 12l-5 2.65zm7.77-4.33-1.2-.5L18 9.06c1.84-.96 2.53-3.23 1.56-5.06s-3.24-2.53-5.07-1.56L6 6.94c-1.29.68-2.07 2.04-2 3.49.07 1.42.93 2.67 2.22 3.25.03.01 1.2.5 1.2.5L6 14.93c-1.83.97-2.53 3.24-1.56 5.07.97 1.83 3.24 2.53 5.07 1.56l8.5-4.5c1.29-.68 2.06-2.04 1.99-3.49-.07-1.42-.94-2.68-2.23-3.25z"/></svg><span>Shorts</span></div>
    <div class="stomp-yt-nav"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M20 7H4V6h16v1zm2 2v12H2V9h20zm-7 6-5-3.27v6.53L15 15zM17 3H7v1h10V3z"/></svg><span>Subscriptions</span></div>
    <div class="stomp-yt-nav"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M12 2a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm0 12c4.42 0 8 2.24 8 5v3H4v-3c0-2.76 3.58-5 8-5z"/></svg><span>You</span></div>
  </nav>
  <div id="stomp-yt-ready-grid">
    <div class="stomp-yt-card"><div class="stomp-yt-thumb"></div><div class="stomp-yt-line"></div><div class="stomp-yt-line short"></div></div>
    <div class="stomp-yt-card"><div class="stomp-yt-thumb"></div><div class="stomp-yt-line"></div><div class="stomp-yt-line short"></div></div>
    <div class="stomp-yt-card"><div class="stomp-yt-thumb"></div><div class="stomp-yt-line"></div><div class="stomp-yt-line short"></div></div>
    <div class="stomp-yt-card"><div class="stomp-yt-thumb"></div><div class="stomp-yt-line"></div><div class="stomp-yt-line short"></div></div>
  </div>
</div>
<script data-yt-ready-boot="1">
(function(){
  var rm=function(){
    var s=document.getElementById("stomp-yt-ready-shell");if(s&&s.parentNode)s.parentNode.removeChild(s);
    var c=document.getElementById("stomp-yt-ready-css");if(c&&c.parentNode)c.parentNode.removeChild(c);
  };
  var ready=function(){
    var g=document.querySelector("ytd-rich-item-renderer,ytd-video-renderer");
    var l=document.querySelector("ytd-masthead #logo-icon svg");
    return Boolean(g&&l);
  };
  if(ready()){rm();return;}
  var obs=new MutationObserver(function(){if(ready()){rm();obs.disconnect();}});
  if(document.body)obs.observe(document.body,{childList:true,subtree:true});
  setTimeout(function(){rm();obs.disconnect();},4500);
})();
</script>"##;
    inject_after_body_open(html, shell)
}

/// Build a Tier 0 `ReadyBundle` using already-fetched HTML + bundled CSS/image payloads
/// (zero extra upstream HTTP requests) so frame 0 paints full styles, logos, and creative images.
#[allow(clippy::too_many_arguments)]
pub fn capture_bundled_ready(
    rule: &ReadyRule,
    url: &str,
    html: &[u8],
    bundled_css: &[(String, Vec<u8>)],
    bundled_images: &[(String, String, Vec<u8>)],
    viewport_width: u32,
    user_agent: &str,
    now_ms: u64,
) -> CaptureOutcome {
    let css_ex: Vec<(String, String, Vec<u8>)> = bundled_css
        .iter()
        .map(|(u, b)| (u.clone(), u.clone(), b.clone()))
        .collect();
    let img_ex: Vec<(String, String, Vec<u8>)> = bundled_images.to_vec();
    capture_bundled_ready_with_scheme(
        rule,
        url,
        html,
        &css_ex,
        &img_ex,
        viewport_width,
        user_agent,
        "",
        now_ms,
    )
}

/// Variant of `capture_bundled_ready` preserving stylesheet final URLs and client color scheme.
#[allow(clippy::too_many_arguments)]
pub fn capture_bundled_ready_with_scheme(
    rule: &ReadyRule,
    url: &str,
    html: &[u8],
    bundled_css: &[(String, String, Vec<u8>)],
    bundled_images: &[(String, String, Vec<u8>)],
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
) -> CaptureOutcome {
    let start = Instant::now();
    let fb = |reason: Fallback| CaptureOutcome::Fallback {
        reason,
        elapsed_ms: elapsed_ms(start),
    };
    if html.len() > MAX_INPUT_HTML_BYTES {
        return fb(Fallback::InputTooLarge);
    }
    let Ok(page) = Url::parse(url) else {
        return fb(Fallback::Unsupported("bad url".into()));
    };

    let prepared = if rule.name == "youtube-home" {
        inject_youtube_ready_shell(html)
    } else {
        html.to_vec()
    };

    let dom = parse_document(RcDom::default(), ParseOpts::default())
        .from_utf8()
        .one(&prepared[..]);
    let root = dom.document.clone();

    let mut nodes = 0usize;
    walk(&root, &mut |_| nodes += 1);
    if nodes > MAX_DOM_NODES {
        return fb(Fallback::TooManyNodes);
    }

    let mut css_map: HashMap<&str, (&str, &[u8])> = HashMap::new();
    for (req_u, final_u, b) in bundled_css {
        if b.is_empty() || b.len() > MAX_STYLESHEET_BYTES {
            continue;
        }
        let base_u = if final_u.is_empty() {
            req_u.as_str()
        } else {
            final_u.as_str()
        };
        css_map.entry(req_u.as_str()).or_insert((base_u, b.as_slice()));
        if !final_u.is_empty() && final_u != req_u {
            css_map.entry(final_u.as_str()).or_insert((base_u, b.as_slice()));
        }
    }
    let img_map: HashMap<&str, String> = bundled_images
        .iter()
        .filter_map(|(u, ct, b)| image_data_uri(ct, b).map(|uri| (u.as_str(), uri)))
        .collect();

    let mut style_links: Vec<Handle> = Vec::new();
    let mut icon_links: Vec<Handle> = Vec::new();
    let mut imgs: Vec<Handle> = Vec::new();
    walk(&root, &mut |n| match tag_of(n).as_deref() {
        Some("link") if attr_of(n, "href").is_some() => {
            if let Some(rel) = attr_of(n, "rel") {
                let lower = rel.to_ascii_lowercase();
                if lower.split_ascii_whitespace().any(|t| t == "stylesheet") {
                    style_links.push(n.clone());
                } else if lower
                    .split_ascii_whitespace()
                    .any(|t| t == "icon" || t == "shortcut")
                {
                    icon_links.push(n.clone());
                }
            }
        }
        Some("img") => imgs.push(n.clone()),
        _ => {}
    });

    let mut inlined = 0u32;
    for link in style_links.into_iter().take(MAX_STYLESHEETS) {
        let Some(href) = attr_of(&link, "href") else { continue };
        let Some(resolved) = resolve_attr_url(&page, &href) else { continue };
        let Some(&(base_src, body)) = css_map.get(resolved.as_str()) else { continue };
        let css = String::from_utf8_lossy(body).into_owned();
        if let Some(parent) = parent_of(&link) {
            replace_child(&parent, &link, new_style_node(&css, base_src));
            inlined += 1;
        }
    }

    let mut images_inlined = 0usize;
    for img in imgs {
        if images_inlined >= MAX_INLINE_IMAGES {
            break;
        }
        let candidate = attr_of(&img, "data-src")
            .or_else(|| attr_of(&img, "data-lazy-src"))
            .or_else(|| attr_of(&img, "src"));
        let Some(raw) = candidate else { continue };
        let Some(resolved) = resolve_attr_url(&page, &raw) else { continue };
        let Some(data_uri) = img_map.get(resolved.as_str()) else { continue };
        if let NodeData::Element { attrs, .. } = &img.data {
            let mut a = attrs.borrow_mut();
            a.retain(|at| {
                let l = &*at.name.local;
                l != "src" && l != "srcset" && l != "loading"
            });
            a.push(Attribute {
                name: QualName::new(None, ns!(), "src".into()),
                value: StrTendril::from(data_uri.as_str()),
            });
            images_inlined += 1;
        }
    }

    for link in icon_links.into_iter().take(4) {
        let Some(href) = attr_of(&link, "href") else { continue };
        let Some(resolved) = resolve_attr_url(&page, &href) else { continue };
        let Some(data_uri) = img_map.get(resolved.as_str()) else { continue };
        if let NodeData::Element { attrs, .. } = &link.data {
            let mut a = attrs.borrow_mut();
            for at in a.iter_mut() {
                if &*at.name.local == "href" {
                    at.value = StrTendril::from(data_uri.as_str());
                }
            }
        }
    }

    finalize_tree_bundle(
        root,
        rule,
        url,
        viewport_width,
        user_agent,
        color_scheme,
        now_ms,
        inlined,
        start,
    )
}

/// Wrap the live `DiscordQrSession` overlay + boot script inside a verified single-use `ReadyBundle`.
pub fn discord_qr_ready_bundle(
    url: &str,
    html: &[u8],
    session: &crate::discord_qr::DiscordQrSession,
    viewport_width: u32,
    user_agent: &str,
    now_ms: u64,
) -> Option<ReadyBundle> {
    let rule = DEFAULT_RULES
        .iter()
        .find(|r| r.name == "discord-login-qr")?;
    let start = Instant::now();
    if html.len() > MAX_INPUT_HTML_BYTES {
        return None;
    }
    let injected = crate::discord_qr::inject_discord_qr_shell(html, session);
    let dom = parse_document(RcDom::default(), ParseOpts::default())
        .from_utf8()
        .one(&injected[..]);
    let root = dom.document.clone();
    let mut nodes = 0usize;
    walk(&root, &mut |_| nodes += 1);
    if nodes > MAX_DOM_NODES {
        return None;
    }
    match finalize_tree_bundle(root, rule, url, viewport_width, user_agent, "", now_ms, 0, start) {
        CaptureOutcome::Ready(b) => Some(*b),
        CaptureOutcome::Fallback { .. } => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_tree_bundle(
    root: Handle,
    rule: &ReadyRule,
    url: &str,
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
    inlined: u32,
    start: Instant,
) -> CaptureOutcome {
    let fb = |reason: Fallback| CaptureOutcome::Fallback {
        reason,
        elapsed_ms: elapsed_ms(start),
    };

    // Predicate: the network is idle here by construction (every fetch above
    // finished); the selector is tested on the finished tree.
    let mut fired_by: Vec<&'static str> = Vec::new();
    if let Some(sel) = rule.ready_selector {
        if !selector_matches(&root, sel) {
            return fb(Fallback::PredicateNotMet);
        }
        fired_by.push("selector");
    }
    if rule.network_idle_ms.is_some() {
        fired_by.push("networkIdle");
    }
    if fired_by.is_empty() {
        fired_by.push("load");
    }

    let node_count = sanitize_tree(&root);

    // Stamp the root the way the TypeScript snapshot does.
    walk(&root, &mut |n| {
        if tag_of(n).as_deref() == Some("html") {
            if let NodeData::Element { attrs, .. } = &n.data {
                let mut a = attrs.borrow_mut();
                a.retain(|x| &*x.name.local != "data-stomp-ssr");
                a.push(Attribute {
                    name: QualName::new(None, ns!(), "data-stomp-ssr".into()),
                    value: StrTendril::from("1"),
                });
            }
        }
    });

    let mut html_out: Vec<u8> = b"<!DOCTYPE html>".to_vec();
    let mut title = String::new();
    let mut styles: Vec<String> = Vec::new();
    let mut theme_color: Option<String> = None;
    let mut color_scheme_meta: Option<String> = None;
    walk(&root, &mut |n| match tag_of(n).as_deref() {
        Some("title") if title.is_empty() => title = text_content(n).trim().to_string(),
        Some("style") => {
            let t = text_content(n);
            if !t.trim().is_empty() {
                styles.push(t.trim().to_string());
            }
        }
        Some("meta") => {
            if let Some(meta_name) = attr_of(n, "name") {
                let lower = meta_name.trim().to_ascii_lowercase();
                if lower == "theme-color" && theme_color.is_none() {
                    if let Some(c) = attr_of(n, "content") {
                        let trimmed = c.trim();
                        if !trimmed.is_empty() {
                            theme_color = Some(trimmed.to_owned());
                        }
                    }
                } else if lower == "color-scheme" && color_scheme_meta.is_none() {
                    if let Some(c) = attr_of(n, "content") {
                        let trimmed = c.trim();
                        if !trimmed.is_empty() {
                            color_scheme_meta = Some(trimmed.to_owned());
                        }
                    }
                }
            }
        }
        _ => {}
    });
    let doc_el = root
        .children
        .borrow()
        .iter()
        .find(|c| tag_of(c).as_deref() == Some("html"))
        .cloned();
    let Some(doc_el) = doc_el else {
        return fb(Fallback::Unsupported("no html element".into()));
    };
    if serialize(
        &mut html_out,
        &SerializableHandle::from(doc_el),
        SerializeOpts {
            traversal_scope: html5ever::serialize::TraversalScope::IncludeNode,
            ..Default::default()
        },
    )
    .is_err()
    {
        return fb(Fallback::Unsupported("serialize failed".into()));
    }
    if html_out.len() > MAX_SNAPSHOT_BYTES {
        return fb(Fallback::SnapshotTooLarge);
    }
    let html_str = String::from_utf8_lossy(&html_out).into_owned();

    let mut snapshot: Vec<u8> = Vec::with_capacity(html_out.len() + 256);
    snapshot.extend_from_slice(b"{\"version\":1,\"html\":");
    json_str(&mut snapshot, &html_str);
    snapshot.extend_from_slice(b",\"title\":");
    json_str(&mut snapshot, &title);
    snapshot.extend_from_slice(b",\"finalUrl\":");
    json_str(&mut snapshot, url);
    if let Some(tc) = theme_color.as_deref() {
        snapshot.extend_from_slice(b",\"themeColor\":");
        json_str(&mut snapshot, tc);
    }
    if let Some(cs) = color_scheme_meta.as_deref() {
        snapshot.extend_from_slice(b",\"colorScheme\":");
        json_str(&mut snapshot, cs);
    }
    snapshot.extend_from_slice(b",\"executedScripts\":[],\"inlineStyles\":[");
    for (i, s) in styles.iter().enumerate() {
        if i > 0 {
            snapshot.push(b',');
        }
        json_str(&mut snapshot, s);
    }
    snapshot.extend_from_slice(format!("],\"ssrNodeCount\":{node_count}}}").as_bytes());

    // No cookies and no storage cross from a capture unless the rule says so;
    // Tier 0 has none to ship either way.
    let ssr_ms = elapsed_ms(start);
    let state = format!(
        "{{\"version\":1,\"executedScripts\":[],\"globals\":{{}},\"storage\":{{\"localStorage\":{{}},\"sessionStorage\":{{}}}},\"cookies\":[],\"pendingTimers\":[],\"stats\":{{\"ssrMs\":{ssr_ms},\"scriptsExecuted\":0,\"domMutations\":0}}}}"
    )
    .into_bytes();
    if snapshot.len() > MAX_SNAPSHOT_BYTES || state.len() > MAX_STATE_BYTES {
        return fb(Fallback::SnapshotTooLarge);
    }

    let digest = bundle_digest(&snapshot, &state);
    let elapsed = elapsed_ms(start);
    let meta = ReadyMeta {
        rule: rule.name,
        fired_by: fired_by.clone(),
        elapsed_ms: elapsed,
        node_count,
        single_use: rule.single_use,
        captured_at_ms: now_ms,
        ttl_ms: rule.ttl_ms,
        digest_hex: digest,
    };
    let mut ready: Vec<u8> = Vec::new();
    ready.extend_from_slice(format!("{{\"version\":{READY_STATE_VERSION},\"rule\":").as_bytes());
    json_str(&mut ready, meta.rule);
    ready.extend_from_slice(b",\"firedBy\":[");
    for (i, f) in fired_by.iter().enumerate() {
        if i > 0 {
            ready.push(b',');
        }
        json_str(&mut ready, f);
    }
    ready.extend_from_slice(
        format!(
            "],\"elapsedMs\":{},\"nodeCount\":{},\"singleUse\":{},\"capturedAt\":{},\"ttlMs\":{},\"digest\":\"{}\"}}",
            meta.elapsed_ms, meta.node_count, meta.single_use, meta.captured_at_ms, meta.ttl_ms, meta.digest_hex
        )
        .as_bytes(),
    );

    // Shareable only when nothing single-use or cookie-bearing is in it.
    let cacheable = !rule.single_use && !rule.capture_cookies;
    let effective_scheme = if !color_scheme.trim().is_empty() {
        color_scheme
    } else {
        color_scheme_meta.as_deref().unwrap_or("")
    };
    CaptureOutcome::Ready(Box::new(ReadyBundle {
        meta,
        snapshot_json: snapshot,
        state_json: state,
        ready_json: ready,
        cacheable,
        cache_key: cache_key(rule, url, viewport_width, user_agent, effective_scheme),
        stylesheets_inlined: inlined,
    }))
}

/// The three wire entries of a ready bundle, in send order: marker, state,
/// snapshot (the client paints on the snapshot once the state is in).
pub fn bundle_entries(url: &str, b: &ReadyBundle) -> Vec<BundleEntry> {
    let hash = fnv1a_64_url(url);
    let mk = |entry_type: u8, payload: Vec<u8>, headers: Vec<(String, String)>| BundleEntry {
        entry_type,
        encoding: ENCODING_RAW,
        status: 200,
        url_hash: hash,
        final_url: url.to_string(),
        content_type: "application/json".into(),
        headers,
        payload,
    };
    vec![
        mk(ENTRY_READY_STATE, b.ready_json.clone(), vec![]),
        mk(ENTRY_STATE_HYDRATE, b.state_json.clone(), vec![]),
        mk(
            ENTRY_DOM_SNAPSHOT,
            b.snapshot_json.clone(),
            vec![
                ("x-stomp-ssr".into(), "1".into()),
                ("x-stomp-ssr-ms".into(), b.meta.elapsed_ms.to_string()),
            ],
        ),
    ]
}

pub fn encode_bundle_frames(url: &str, b: &ReadyBundle, resp_key: &[u8; 16]) -> Vec<u8> {
    let mut out = Vec::new();
    for e in bundle_entries(url, b) {
        out.extend_from_slice(&encode_response_frame(&e, resp_key));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{decode_response_frame, response_key};
    use std::collections::HashMap;
    use std::sync::Mutex;

    const FIXTURE: &str = include_str!("../tests/fixtures/ready_login.html");
    const FIXTURE_CSS: &str = "body{background:#111;color:#eee}.qr-box{width:200px}";

    struct Mock {
        routes: HashMap<String, FetchResponse>,
        calls: Mutex<Vec<(String, Vec<(String, String)>)>>,
    }

    impl Fetcher for Mock {
        fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
            self.calls
                .lock()
                .unwrap()
                .push((req.url.clone(), req.headers.clone()));
            self.routes
                .get(&req.url)
                .cloned()
                .ok_or_else(|| FetchError::ConnectFailed("no route".into()))
        }
    }

    fn mock() -> Mock {
        let mut routes = HashMap::new();
        for (url, body, ct, hdrs) in [
            (
                "https://login.static.example/app.css",
                FIXTURE_CSS,
                "text/css",
                vec![],
            ),
            (
                "https://login.static.example/cookie.css",
                "p{margin:0}",
                "text/css",
                vec![("Set-Cookie".to_string(), "sid=abc".to_string())],
            ),
        ] {
            routes.insert(
                url.to_string(),
                FetchResponse {
                    status: 200,
                    final_url: url.to_string(),
                    content_type: ct.to_string(),
                    headers: hdrs,
                    body: body.as_bytes().to_vec(),
                },
            );
        }
        Mock {
            routes,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn static_rule() -> ReadyRule {
        DEFAULT_RULES[1].clone()
    }

    fn input<'a>(rule: &'a ReadyRule, m: &'a Mock, html: &'a [u8]) -> CaptureInput<'a> {
        CaptureInput {
            url: "https://login.static.example/login",
            html,
            rule,
            fetcher: m,
            viewport_width: 1440,
            user_agent: "Mozilla/5.0 Chrome/130",
            now_ms: 1_000,
        }
    }

    fn ready(o: CaptureOutcome) -> ReadyBundle {
        match o {
            CaptureOutcome::Ready(b) => *b,
            CaptureOutcome::Fallback { reason, .. } => panic!("fallback: {reason:?}"),
        }
    }

    #[test]
    fn rule_table_matches_host_and_path() {
        assert_eq!(
            match_rule(DEFAULT_RULES, "https://discord.com/login?redirect_to=%2F")
                .map(|r| r.name),
            Some("discord-login-qr")
        );
        assert!(match_rule(DEFAULT_RULES, "https://discord.com/channels/@me").is_none());
        assert!(match_rule(DEFAULT_RULES, "https://evil.test/login").is_none());
        assert!(match_rule(DEFAULT_RULES, "https://notdiscord.com/login").is_none());
        assert_eq!(
            match_rule(DEFAULT_RULES, "https://a.b.static.example/x").map(|r| r.name),
            Some("static-dom-loaded")
        );
        assert!(match_rule(DEFAULT_RULES, "ftp://discord.com/login").is_none());
    }

    #[test]
    fn selector_subset() {
        let dom = parse_document(RcDom::default(), ParseOpts::default())
            .from_utf8()
            .one(FIXTURE.as_bytes());
        let r = &dom.document;
        assert!(selector_matches(r, "body"));
        assert!(selector_matches(r, "#login"));
        assert!(selector_matches(r, "div.qr-box"));
        assert!(selector_matches(r, "form#login .qr-box"));
        assert!(selector_matches(r, "[class*=qr]"));
        assert!(selector_matches(r, "nope, #login"));
        assert!(!selector_matches(r, "svg[data-ready-qr]"));
        assert!(!selector_matches(r, "#login > .qr-box"));
        assert!(!selector_matches(r, "[unterminated"));
    }

    #[test]
    fn tier0_captures_and_inlines_css() {
        let m = mock();
        let rule = static_rule();
        let b = ready(capture_tier0(&input(&rule, &m, FIXTURE.as_bytes())));
        // app.css is inlined; cookie.css sets a cookie and evil.test is off the
        // allowlist, so both stay links for the client to load itself.
        assert_eq!(b.stylesheets_inlined, 1);
        let snap = String::from_utf8(b.snapshot_json.clone()).unwrap();
        assert!(snap.contains("background:#111"));
        assert!(snap.contains("cookie.css") && snap.contains("evil.test/track.css"));
        assert!(!snap.contains("href=\\\"/app.css\\\""));
        assert!(snap.contains("data-stomp-ssr"));
        // srcdoc and javascript: URLs are gone.
        assert!(!snap.contains("srcdoc"));
        assert!(!snap.contains("javascript:"));
        assert!(snap.contains("data:,"));
        assert_eq!(b.meta.fired_by, vec!["selector", "networkIdle"]);
        assert!(b.cacheable);
        // The marker digest binds snapshot and state.
        assert_eq!(b.meta.digest_hex, bundle_digest(&b.snapshot_json, &b.state_json));
        assert!(String::from_utf8(b.ready_json.clone())
            .unwrap()
            .contains(&b.meta.digest_hex));
    }

    #[test]
    fn capture_sends_no_visitor_headers() {
        let m = mock();
        let rule = static_rule();
        let _ = ready(capture_tier0(&input(&rule, &m, FIXTURE.as_bytes())));
        let calls = m.calls.lock().unwrap();
        assert!(!calls.is_empty());
        for (_, headers) in calls.iter() {
            for (k, _) in headers {
                let k = k.to_ascii_lowercase();
                assert!(k != "cookie" && k != "authorization" && k != "x-forwarded-for");
            }
        }
    }

    #[test]
    fn egress_allowlist_blocks_foreign_hosts() {
        let m = mock();
        let g = GuardedFetcher {
            inner: &m,
            page_host: "login.static.example".into(),
            allowed: &[],
        };
        assert!(g.allows("https://login.static.example/app.css"));
        assert!(!g.allows("https://evil.test/x.css"));
        assert!(!g.allows("http://127.0.0.1/x"));
        assert!(!g.allows("https://user:pw@login.static.example/x"));
        assert!(!g.allows("file:///etc/passwd"));
        let r = g.fetch(&FetchRequest {
            url: "https://evil.test/x.css".into(),
            method: "GET".into(),
            headers: vec![],
            body: vec![],
        });
        assert!(matches!(r, Err(FetchError::EgressBlocked(_))));
        assert!(m.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn js_rule_and_missing_selector_fall_back() {
        let m = mock();
        let js = DEFAULT_RULES[0].clone();
        match capture_tier0(&input(&js, &m, FIXTURE.as_bytes())) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::NeedsJs),
            _ => panic!("expected fallback"),
        }
        let mut rule = static_rule();
        rule.ready_selector = Some("svg[data-ready-qr]");
        match capture_tier0(&input(&rule, &m, FIXTURE.as_bytes())) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::PredicateNotMet),
            _ => panic!("expected fallback"),
        }
    }

    #[test]
    fn deadline_falls_back() {
        struct Slow;
        impl Fetcher for Slow {
            fn fetch(&self, _r: &FetchRequest) -> Result<FetchResponse, FetchError> {
                std::thread::sleep(Duration::from_millis(60));
                Err(FetchError::ConnectFailed("slow".into()))
            }
        }
        let mut rule = static_rule();
        rule.max_wait_ms = 20;
        let slow = Slow;
        let out = capture_tier0(&CaptureInput {
            url: "https://login.static.example/login",
            html: FIXTURE.as_bytes(),
            rule: &rule,
            fetcher: &slow,
            viewport_width: 1440,
            user_agent: "",
            now_ms: 0,
        });
        match out {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::Deadline),
            _ => panic!("expected deadline fallback"),
        }
    }

    #[test]
    fn size_and_node_caps() {
        let m = mock();
        let rule = static_rule();
        let big = vec![b'a'; MAX_INPUT_HTML_BYTES + 1];
        match capture_tier0(&input(&rule, &m, &big)) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::InputTooLarge),
            _ => panic!("expected fallback"),
        }
        let many = format!("<body>{}</body>", "<i></i>".repeat(MAX_DOM_NODES + 10));
        match capture_tier0(&input(&rule, &m, many.as_bytes())) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::TooManyNodes),
            _ => panic!("expected fallback"),
        }
        // Over the snapshot cap after serialization, under the node cap.
        let fat = format!("<body><p>{}</p></body>", "x".repeat(MAX_SNAPSHOT_BYTES + 10));
        match capture_tier0(&input(&rule, &m, fat.as_bytes())) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::SnapshotTooLarge),
            _ => panic!("expected fallback"),
        }
    }

    #[test]
    fn cache_key_excludes_visitor_state() {
        let rule = static_rule();
        let a = cache_key(&rule, "https://x.static.example/p?q=1#frag", 1440, "Chrome/1", "dark");
        let b = cache_key(&rule, "https://u:p@x.static.example/p?q=1", 1500, "Chrome/2", "dark");
        assert_eq!(a, b);
        assert!(a.starts_with("rs2|"));
        assert!(!a.contains("frag") && !a.contains("u:p"));
        assert_ne!(
            a,
            cache_key(&rule, "https://x.static.example/p?q=1", 400, "Chrome/1", "dark")
        );
        assert_ne!(
            a,
            cache_key(&rule, "https://x.static.example/p?q=2", 1440, "Chrome/1", "dark")
        );
        assert_ne!(
            a,
            cache_key(&rule, "https://x.static.example/p?q=1", 1440, "Firefox/1", "dark")
        );
        assert_ne!(
            a,
            cache_key(&rule, "https://x.static.example/p?q=1", 1440, "Chrome/1", "light")
        );
    }

    #[test]
    fn absolutizes_css_urls_and_preserves_theme_color_and_color_scheme_meta() {
        let css = "body{background:url('../img/bg.png');mask-image:url(/icons/m.svg)}@font-face{src:url(fonts/inter.woff2)}.keep{background:url(data:image/png;base64,AAA)}";
        let abs = absolutize_css_urls(css, "https://cdn.example.com/assets/css/app.css");
        assert!(abs.contains("url(\"https://cdn.example.com/assets/img/bg.png\")"));
        assert!(abs.contains("url(\"https://cdn.example.com/icons/m.svg\")"));
        assert!(abs.contains("url(\"https://cdn.example.com/assets/css/fonts/inter.woff2\")"));
        assert!(abs.contains("url(data:image/png;base64,AAA)"));

        let rule = match_exact_ready_rule(DEFAULT_RULES, "https://duckduckgo.com/").unwrap();
        assert_eq!(rule.name, "duckduckgo-home");
        let html = br##"<html><head><meta name="theme-color" content="#1c1c1c"><meta name="color-scheme" content="dark light"><link rel="stylesheet" href="/css/theme.css"></head><body><main>DDG</main></body></html>"##;
        let bundled_css = vec![(
            "https://duckduckgo.com/css/theme.css".into(),
            b".hero{background-image:url('../img/logo.svg')}".to_vec(),
        )];
        let out = ready(capture_bundled_ready(
            rule,
            "https://duckduckgo.com/",
            html,
            &bundled_css,
            &[],
            1280,
            "Chrome/134",
            1,
        ));
        let snap = String::from_utf8(out.snapshot_json).unwrap();
        assert!(snap.contains("https://duckduckgo.com/img/logo.svg"));
        assert!(snap.contains("theme-color"));
        assert!(snap.contains("#1c1c1c"));
        assert!(snap.contains("color-scheme"));
        assert!(snap.contains("dark light"));
        assert!(snap.contains("\"themeColor\":\"#1c1c1c\""));
        assert!(snap.contains("\"colorScheme\":\"dark light\""));
    }

    #[test]
    fn single_use_and_cookie_rules_are_never_cacheable() {
        let m = mock();
        let mut rule = static_rule();
        rule.single_use = true;
        assert!(!ready(capture_tier0(&input(&rule, &m, FIXTURE.as_bytes()))).cacheable);
        let mut rule = static_rule();
        rule.capture_cookies = true;
        assert!(!ready(capture_tier0(&input(&rule, &m, FIXTURE.as_bytes()))).cacheable);
        assert!(looks_like_auth_key("authToken"));
        assert!(!looks_like_auth_key("theme"));
    }

    #[test]
    fn frames_round_trip_in_send_order() {
        let m = mock();
        let rule = static_rule();
        let b = ready(capture_tier0(&input(&rule, &m, FIXTURE.as_bytes())));
        let key = [7u8; 16];
        let rk = response_key(&key);
        let wire = encode_bundle_frames("https://login.static.example/login", &b, &rk);
        let mut pos = 0;
        let mut types = Vec::new();
        while pos < wire.len() {
            let (e, used) = decode_response_frame(&wire[pos..], &rk).unwrap();
            types.push(e.entry_type);
            pos += used;
        }
        assert_eq!(
            types,
            vec![ENTRY_READY_STATE, ENTRY_STATE_HYDRATE, ENTRY_DOM_SNAPSHOT]
        );
    }

    #[test]
    fn capture_time_budget_on_fixture() {
        let m = mock();
        let rule = static_rule();
        let mut worst = 0u32;
        for _ in 0..20 {
            if let CaptureOutcome::Ready(b) = capture_tier0(&input(&rule, &m, FIXTURE.as_bytes())) {
                worst = worst.max(b.meta.elapsed_ms);
            }
        }
        assert!(worst < 200, "tier 0 fixture capture took {worst} ms");
    }

    #[test]
    fn exact_ready_rules_match_homepages_only() {
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://www.youtube.com/")
                .map(|r| r.name),
            Some("youtube-home")
        );
        assert!(match_exact_ready_rule(DEFAULT_RULES, "https://www.youtube.com/watch?v=1").is_none());
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://www.google.com/?hl=en")
                .map(|r| r.name),
            Some("google-home")
        );
        assert!(match_exact_ready_rule(DEFAULT_RULES, "https://www.google.com/search?q=hi").is_none());
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://www.reddit.com/")
                .map(|r| r.name),
            Some("reddit-home")
        );
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://fracit.al/_/v?slot=box")
                .map(|r| r.name),
            Some("fracital-ad-frame")
        );
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://discord.com/login")
                .map(|r| r.name),
            Some("discord-login-qr")
        );
    }

    #[test]
    fn bundled_ready_inlines_css_eager_images_and_youtube_shell() {
        let yt_rule = match_exact_ready_rule(DEFAULT_RULES, "https://www.youtube.com/").unwrap();
        let html = br#"<html><head><title>YouTube</title><link rel="stylesheet" href="/s.css"><link rel="icon" href="/fav.png"></head><body><img loading="lazy" data-src="/thumb.png" srcset="/thumb2.png 2x"><div id="app"></div></body></html>"#;
        let css = vec![("https://www.youtube.com/s.css".into(), b"body{color:#fff}".to_vec())];
        let imgs = vec![
            ("https://www.youtube.com/thumb.png".into(), "image/png".into(), b"\x89PNG\r\n\x1a\n".to_vec()),
            ("https://www.youtube.com/fav.png".into(), "image/png".into(), b"\x89PNGfav".to_vec()),
        ];
        let out = ready(capture_bundled_ready(
            yt_rule,
            "https://www.youtube.com/",
            html,
            &css,
            &imgs,
            1440,
            "Chrome/134",
            1700,
        ));
        let snap = String::from_utf8(out.snapshot_json.clone()).unwrap();
        assert!(snap.contains("data-ready-src"));
        assert!(snap.contains("data:image/png;base64,"));
        assert!(!snap.contains("loading=\\\"lazy\\\""));
        assert!(snap.contains("stomp-yt-ready-shell"));
        assert!(snap.contains("data-ready-logo"));
        assert_eq!(out.meta.digest_hex, bundle_digest(&out.snapshot_json, &out.state_json));

        let ad_rule = match_exact_ready_rule(DEFAULT_RULES, "https://fracit.al/_/v?slot=box").unwrap();
        let ad_html = br#"<html><body><img data-lazy-src="https://rev.iq/ad.webp" loading="lazy"></body></html>"#;
        let ad_imgs = vec![("https://rev.iq/ad.webp".into(), "image/webp".into(), b"RIFF0000WEBP".to_vec())];
        let ad_out = ready(capture_bundled_ready(
            ad_rule,
            "https://fracit.al/_/v?slot=box",
            ad_html,
            &[],
            &ad_imgs,
            300,
            "Chrome/134",
            1700,
        ));
        let ad_snap = String::from_utf8(ad_out.snapshot_json).unwrap();
        assert!(ad_snap.contains("data:image/webp;base64,"));
    }

    #[test]
    fn reddit_js_challenge_falls_back_while_shreddit_app_succeeds() {
        let rule = match_exact_ready_rule(DEFAULT_RULES, "https://www.reddit.com/").unwrap();
        let challenge = b"<html><body><div id=\"challenge\">js_challenge</div></body></html>";
        match capture_bundled_ready(rule, "https://www.reddit.com/", challenge, &[], &[], 1280, "Chrome/134", 1) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::PredicateNotMet),
            _ => panic!("challenge HTML must fall back untouched"),
        }
        let home = b"<html><body><shreddit-app><img src=\"https://www.redditstatic.com/logo.png\"></shreddit-app></body></html>";
        let out = ready(capture_bundled_ready(
            rule,
            "https://www.reddit.com/",
            home,
            &[],
            &[("https://www.redditstatic.com/logo.png".into(), "image/png".into(), b"PNGDATA".to_vec())],
            1280,
            "Chrome/134",
            1,
        ));
        let snap = String::from_utf8(out.snapshot_json).unwrap();
        assert!(snap.contains("data:image/png;base64,"));
    }

    #[test]
    fn discord_qr_ready_bundle_is_single_use_and_verified() {
        let ann = crate::ws_handoff::WsHandoffAnnouncement {
            token: "tok".into(),
            url: "wss://remote-auth-gateway.discord.gg/?v=2".into(),
            origin: "https://discord.com".into(),
            protocol: String::new(),
            ttl_ms: 20_000,
            buffered_frames: vec![],
        };
        let session = crate::discord_qr::DiscordQrSession {
            announcement: ann,
            fingerprint: "abcDEF123456".into(),
            pkcs8_b64: "MIIBVQIBADAN".into(),
            qr_svg: crate::discord_qr::encode_qr_svg("https://discord.com/ra/abcDEF123456").unwrap(),
            heartbeat_ms: 41_250,
            timeout_ms: 120_000,
        };
        let b = discord_qr_ready_bundle(
            "https://discord.com/login",
            b"<html><body><div id=\"app-mount\"></div></body></html>",
            &session,
            1280,
            "Chrome/134",
            999,
        )
        .expect("discord qr ready bundle");
        assert!(b.meta.single_use);
        assert!(!b.cacheable);
        assert_eq!(b.meta.rule, "discord-login-qr");
        assert_eq!(b.meta.digest_hex, bundle_digest(&b.snapshot_json, &b.state_json));
        let snap = String::from_utf8(b.snapshot_json).unwrap();
        assert!(snap.contains("data-ready-qr"));
        assert!(snap.contains("stomp-ready-qr-root"));
    }
}
