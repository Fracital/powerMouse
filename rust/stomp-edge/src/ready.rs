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
/// Cap on snapshots that inline external stylesheets or data URIs so a small
/// HTML document never bloats into a multi-megabyte `DOM_SNAPSHOT`.
pub const MAX_INLINED_SNAPSHOT_BYTES: usize = 512 * 1024;
pub const MAX_STATE_BYTES: usize = 1024 * 1024;
pub const MAX_INPUT_HTML_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_DOM_NODES: usize = 200_000;
pub const MAX_STYLESHEET_BYTES: usize = 1024 * 1024;
pub const MAX_STYLESHEETS: usize = 320;
pub const MAX_INLINED_CSS_BYTES: usize = 256 * 1024;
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
        ready_selector: Some("body"),
        ready_expr: None,
        network_idle_ms: Some(0),
        max_wait_ms: 450,
        capture_cookies: false,
        single_use: false,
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
    if let Some(base) = pattern.strip_prefix("*.") {
        if host.eq_ignore_ascii_case(base) {
            return true;
        }
        let h_len = host.len();
        let b_len = base.len();
        h_len > b_len
            && host.as_bytes()[h_len - b_len - 1] == b'.'
            && host[h_len - b_len..].eq_ignore_ascii_case(base)
    } else {
        host.eq_ignore_ascii_case(pattern)
    }
}

fn is_duckduckgo_serp_query(u: &Url) -> bool {
    u.query_pairs()
        .any(|(k, _)| k.eq_ignore_ascii_case("q") || k.eq_ignore_ascii_case("ia"))
}

fn rule_allows_url(r: &ReadyRule, u: &Url) -> bool {
    if r.name == "duckduckgo-home" {
        let path = u.path();
        if !(path.is_empty() || path == "/") || is_duckduckgo_serp_query(u) {
            return false;
        }
    }
    true
}

pub fn match_rule<'a>(rules: &'a [ReadyRule], raw_url: &str) -> Option<&'a ReadyRule> {
    let u = Url::parse(raw_url).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    let host = u.host_str()?;
    rules.iter().find(|r| {
        host_matches(r.host, host)
            && u.path().starts_with(r.path_prefix)
            && rule_allows_url(r, &u)
    })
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
        if !host_matches(r.host, host) || !rule_allows_url(r, &u) {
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
    let mut i = 0usize;
    let mut found = "other";
    let ub = ua.as_bytes();
    while let Some(rel) = ua[i..].find('/') {
        let slash = i + rel;
        let head = &ub[..slash];
        if head.len() >= 7 && head[head.len() - 7..].eq_ignore_ascii_case(b"firefox") {
            return "gecko";
        }
        if (head.len() >= 6 && head[head.len() - 6..].eq_ignore_ascii_case(b"chrome"))
            || (head.len() >= 8 && head[head.len() - 8..].eq_ignore_ascii_case(b"chromium"))
            || (head.len() >= 3 && head[head.len() - 3..].eq_ignore_ascii_case(b"edg"))
        {
            found = "chromium";
        } else if found == "other"
            && head.len() >= 6
            && head[head.len() - 6..].eq_ignore_ascii_case(b"safari")
        {
            found = "webkit";
        }
        i = slash + 1;
    }
    found
}

pub fn color_scheme_class(color_scheme: &str) -> &'static str {
    let s = color_scheme.trim();
    match s.len() {
        4 if s.eq_ignore_ascii_case("dark") => "dark",
        5 if s.eq_ignore_ascii_case("light") => "light",
        _ => "auto",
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
        Err(_) => {
            let mut key = String::with_capacity(12 + rule.name.len());
            key.push_str("rs2|");
            key.push_str(rule.name);
            key.push_str("|invalid");
            return key;
        }
    };
    u.set_fragment(None);
    let _ = u.set_username("");
    let _ = u.set_password(None);
    let vp = viewport_class(viewport_width);
    let ua = ua_class(user_agent);
    let cs = color_scheme_class(color_scheme);
    let us = u.as_str();
    let mut key = String::with_capacity(8 + rule.name.len() + vp.len() + ua.len() + cs.len() + us.len());
    key.push_str("rs2|");
    key.push_str(rule.name);
    key.push('|');
    key.push_str(vp);
    key.push('|');
    key.push_str(ua);
    key.push('|');
    key.push_str(cs);
    key.push('|');
    key.push_str(us);
    key
}

pub fn looks_like_auth_key(key: &str) -> bool {
    let b = key.as_bytes();
    let len = b.len();
    for i in 0..len {
        let rem = &b[i..];
        match b[i] | 32 {
            b't' if rem.len() >= 5 && rem[..5].eq_ignore_ascii_case(b"token") => return true,
            b'a' if rem.len() >= 4 && rem[..4].eq_ignore_ascii_case(b"auth") => return true,
            b's' if (rem.len() >= 7 && rem[..7].eq_ignore_ascii_case(b"session"))
                || (rem.len() >= 6 && rem[..6].eq_ignore_ascii_case(b"secret")) =>
            {
                return true;
            }
            b'p' if rem.len() >= 8 && rem[..8].eq_ignore_ascii_case(b"password") => return true,
            b'n' if rem.len() >= 5 && rem[..5].eq_ignore_ascii_case(b"nonce") => return true,
            b'j' if rem.len() >= 3 && rem[..3].eq_ignore_ascii_case(b"jwt") => return true,
            b'l' if rem.len() >= 5 && rem[..5].eq_ignore_ascii_case(b"login") => return true,
            _ => {}
        }
    }
    false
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

pub(crate) fn attr_of(node: &Handle, name: &str) -> Option<String> {
    if let NodeData::Element { attrs, .. } = &node.data {
        return attrs
            .borrow()
            .iter()
            .find(|a| &*a.name.local == name)
            .map(|a| a.value.to_string());
    }
    None
}

pub(crate) fn tag_of(node: &Handle) -> Option<String> {
    if let NodeData::Element { name, .. } = &node.data {
        return Some(name.local.to_string());
    }
    None
}

#[inline]
pub(crate) fn is_tag(node: &Handle, expected: &str) -> bool {
    matches!(&node.data, NodeData::Element { name, .. } if &*name.local == expected)
}

#[inline]
pub(crate) fn is_element(node: &Handle) -> bool {
    matches!(&node.data, NodeData::Element { .. })
}

#[inline]
pub(crate) fn has_attr(node: &Handle, name: &str) -> bool {
    if let NodeData::Element { attrs, .. } = &node.data {
        return attrs.borrow().iter().any(|a| &*a.name.local == name);
    }
    false
}

#[inline]
pub(crate) fn attr_eq(node: &Handle, name: &str, expected: &str) -> bool {
    if let NodeData::Element { attrs, .. } = &node.data {
        return attrs
            .borrow()
            .iter()
            .find(|a| &*a.name.local == name)
            .is_some_and(|a| &*a.value == expected);
    }
    false
}

pub(crate) fn walk(node: &Handle, f: &mut dyn FnMut(&Handle)) {
    f(node);
    for c in node.children.borrow().iter() {
        walk(c, f);
    }
}

pub(crate) fn parent_of(node: &Handle) -> Option<Handle> {
    let weak = node.parent.take();
    let p = weak.as_ref().and_then(|w| w.upgrade());
    node.parent.set(weak);
    p
}

pub(crate) fn text_content(node: &Handle) -> String {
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
struct Compound<'a> {
    tag: Option<std::borrow::Cow<'a, str>>,
    id: Option<&'a str>,
    classes: Vec<&'a str>,
    /// (name, op, value): op is None for presence, '=' exact, '*' substring.
    attrs: Vec<(&'a str, Option<char>, &'a str)>,
}

const CSS_IDENT_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = b'0';
    while i <= b'9' {
        t[i as usize] = 1;
        i += 1;
    }
    let mut i = b'A';
    while i <= b'Z' {
        t[i as usize] = 1;
        i += 1;
    }
    let mut i = b'a';
    while i <= b'z' {
        t[i as usize] = 1;
        i += 1;
    }
    t[b'-' as usize] = 1;
    t[b'_' as usize] = 1;
    t
};

fn parse_compound<'a>(s: &'a str) -> Option<Compound<'a>> {
    let mut c = Compound::default();
    let bytes = s.as_bytes();
    let mut i = 0usize;
    let ident = |i: &mut usize| -> &'a str {
        let st = *i;
        while *i < bytes.len() {
            let b = bytes[*i];
            if CSS_IDENT_LUT[b as usize] != 0 {
                *i += 1;
            } else if b >= 0x80 {
                let ch = s[*i..].chars().next().unwrap();
                if ch.is_alphanumeric() {
                    *i += ch.len_utf8();
                } else {
                    break;
                }
            } else {
                break;
            }
        }
        &s[st..*i]
    };
    while i < bytes.len() {
        match bytes[i] {
            b'*' => i += 1,
            b'#' => {
                i += 1;
                c.id = Some(ident(&mut i));
            }
            b'.' => {
                i += 1;
                c.classes.push(ident(&mut i));
            }
            b'[' => {
                i += 1;
                let name = ident(&mut i);
                let mut op = None;
                let mut val: &'a str = "";
                if i < bytes.len()
                    && (bytes[i] == b'=' || (bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'=')))
                {
                    op = Some(if bytes[i] == b'*' { '*' } else { '=' });
                    i += if bytes[i] == b'*' { 2 } else { 1 };
                    let quote = bytes.get(i).copied().filter(|q| *q == b'"' || *q == b'\'');
                    if quote.is_some() {
                        i += 1;
                    }
                    let vs = i;
                    while i < bytes.len()
                        && Some(bytes[i]) != quote
                        && (quote.is_some() || bytes[i] != b']')
                    {
                        i += 1;
                    }
                    val = &s[vs..i];
                    if quote.is_some() {
                        i += 1;
                    }
                }
                if bytes.get(i) != Some(&b']') {
                    return None;
                }
                i += 1;
                c.attrs.push((name, op, val));
            }
            b if b.is_ascii_alphabetic() => {
                let tag = ident(&mut i);
                c.tag = Some(if tag.bytes().any(|ch| ch.is_ascii_uppercase()) {
                    std::borrow::Cow::Owned(tag.to_ascii_lowercase())
                } else {
                    std::borrow::Cow::Borrowed(tag)
                });
            }
            b if b >= 0x80 => {
                let ch = s[i..].chars().next().unwrap();
                if ch.is_alphabetic() {
                    let tag = ident(&mut i);
                    c.tag = Some(if tag.bytes().any(|ch| ch.is_ascii_uppercase()) {
                        std::borrow::Cow::Owned(tag.to_ascii_lowercase())
                    } else {
                        std::borrow::Cow::Borrowed(tag)
                    });
                } else {
                    return None;
                }
            }
            _ => return None,
        }
    }
    Some(c)
}

fn compound_matches(c: &Compound<'_>, n: &Handle) -> bool {
    let NodeData::Element { name, attrs, .. } = &n.data else {
        return false;
    };
    if let Some(t) = &c.tag {
        if &*name.local != t.as_ref() {
            return false;
        }
    }
    if c.id.is_none() && c.classes.is_empty() && c.attrs.is_empty() {
        return true;
    }
    let borrowed = attrs.borrow();
    if let Some(id) = c.id {
        if !borrowed
            .iter()
            .find(|a| &*a.name.local == "id")
            .is_some_and(|a| &*a.value == id)
        {
            return false;
        }
    }
    if !c.classes.is_empty() {
        let Some(cls) = borrowed
            .iter()
            .find(|a| &*a.name.local == "class")
            .map(|a| &*a.value)
        else {
            return false;
        };
        if !c
            .classes
            .iter()
            .all(|&k| cls.split_ascii_whitespace().any(|tok| tok == k))
        {
            return false;
        }
    }
    for &(attr_name, op, val) in &c.attrs {
        let Some(v) = borrowed
            .iter()
            .find(|a| &*a.name.local == attr_name)
            .map(|a| &*a.value)
        else {
            return false;
        };
        match op {
            Some('=') if v != val => return false,
            Some('*') if !v.contains(val) => return false,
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
        let mut parts: Vec<&str> = Vec::with_capacity(4);
        let trimmed = group.trim();
        let gbytes = trimmed.as_bytes();
        let mut start = 0usize;
        let mut depth = 0i32;
        let mut i = 0usize;
        while i < gbytes.len() {
            let b = gbytes[i];
            if b == b'[' {
                depth += 1;
                i += 1;
            } else if b == b']' {
                depth -= 1;
                i += 1;
            } else if depth == 0 && b.is_ascii_whitespace() {
                if i > start {
                    parts.push(&trimmed[start..i]);
                }
                i += 1;
                while i < gbytes.len() && gbytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                start = i;
            } else if b >= 0x80 {
                let ch = trimmed[i..].chars().next().unwrap();
                let ch_len = ch.len_utf8();
                if depth == 0 && ch.is_whitespace() {
                    if i > start {
                        parts.push(&trimmed[start..i]);
                    }
                    i += ch_len;
                    start = i;
                } else {
                    i += ch_len;
                }
            } else {
                i += 1;
            }
        }
        if start < gbytes.len() {
            parts.push(&trimmed[start..]);
        }
        let compounds: Option<Vec<Compound<'_>>> =
            parts.iter().map(|&p| parse_compound(p)).collect();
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
    let Some(&b0) = v.as_bytes().first() else {
        return false;
    };
    if b0 > 32 && b0 < 127 && !matches!(b0, b'j' | b'J' | b'v' | b'V') {
        return false;
    }
    const JS: &[u8] = b"javascript:";
    const VB: &[u8] = b"vbscript:";
    let mut js_ok = true;
    let mut vb_ok = true;
    let mut idx = 0usize;
    for c in v.chars() {
        if c.is_ascii_control() || c.is_whitespace() {
            continue;
        }
        if !c.is_ascii() {
            return false;
        }
        let b = (c as u8).to_ascii_lowercase();
        if js_ok && (idx >= JS.len() || b != JS[idx]) {
            js_ok = false;
        }
        if vb_ok && (idx >= VB.len() || b != VB[idx]) {
            vb_ok = false;
        }
        if !js_ok && !vb_ok {
            return false;
        }
        idx += 1;
        if (js_ok && idx == JS.len()) || (vb_ok && idx == VB.len()) {
            return true;
        }
    }
    false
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

#[inline]
fn is_css_fn_boundary(bytes: &[u8], i: usize) -> bool {
    i == 0 || CSS_IDENT_LUT[bytes[i - 1] as usize] == 0
}

fn resolve_css_ref(base: &Url, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let tb = trimmed.as_bytes();
    if tb[0] == b'#' {
        return None;
    }
    let is_ignored_scheme = match tb[0] | 32 {
        b'd' => tb.len() >= 5 && tb[..5].eq_ignore_ascii_case(b"data:"),
        b'b' => tb.len() >= 5 && tb[..5].eq_ignore_ascii_case(b"blob:"),
        b'j' => tb.len() >= 11 && tb[..11].eq_ignore_ascii_case(b"javascript:"),
        b'm' => tb.len() >= 7 && tb[..7].eq_ignore_ascii_case(b"mailto:"),
        _ => false,
    };
    if is_ignored_scheme {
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

fn is_skipped_stylesheet_link(node: &Handle) -> bool {
    let NodeData::Element { attrs, .. } = &node.data else {
        return false;
    };
    for attr in attrs.borrow().iter() {
        match &*attr.name.local {
            "disabled" => return true,
            "rel" => {
                if attr
                    .value
                    .split_ascii_whitespace()
                    .any(|t| t.len() == 9 && t.eq_ignore_ascii_case("alternate"))
                {
                    return true;
                }
            }
            "media" => {
                let m = attr.value.trim();
                if (m.len() == 5 && m.eq_ignore_ascii_case("print"))
                    || (m.len() == 10 && m.eq_ignore_ascii_case("only print"))
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Rewrite relative `url(...)`, bare `@import "..."`, and quoted `image-set("...")` paths
/// inside an inlined stylesheet against `base_url` so relative backgrounds, imports, icons,
/// and fonts resolve cleanly inside `<style data-ready-src>`.
pub fn absolutize_css_urls(css: &str, base_url: &str) -> String {
    let Ok(base) = Url::parse(base_url) else {
        return css.to_owned();
    };
    let bytes = css.as_bytes();
    let mut out = String::with_capacity(css.len() + 64);
    let mut i = 0usize;
    let mut last_copied = 0usize;

    let push_escaped_url = |dst: &mut String, resolved: &str| {
        let rb = resolved.as_bytes();
        let mut start = 0usize;
        let mut idx = 0usize;
        while idx < rb.len() {
            let b = rb[idx];
            if b == b'"' || b == b'\\' {
                if idx > start {
                    dst.push_str(&resolved[start..idx]);
                }
                dst.push('\\');
                dst.push(b as char);
                idx += 1;
                start = idx;
            } else {
                idx += 1;
            }
        }
        if start < rb.len() {
            dst.push_str(&resolved[start..]);
        }
    };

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
        // Bare `@import "path.css"` or `@import 'path.css'`
        if b == b'@'
            && i + 7 <= bytes.len()
            && (bytes[i + 1] | 32) == b'i'
            && (bytes[i + 2] | 32) == b'm'
            && (bytes[i + 3] | 32) == b'p'
            && (bytes[i + 4] | 32) == b'o'
            && (bytes[i + 5] | 32) == b'r'
            && (bytes[i + 6] | 32) == b't'
            && bytes
                .get(i + 7)
                .is_some_and(|c| c.is_ascii_whitespace() || *c == b'"' || *c == b'\'')
        {
            let mut j = i + 7;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let q = bytes[j];
                let str_start = j + 1;
                let mut k = str_start;
                while k < bytes.len() && bytes[k] != q {
                    if bytes[k] == b'\\' && k + 1 < bytes.len() {
                        k += 2;
                    } else {
                        k += 1;
                    }
                }
                if k < bytes.len() {
                    let raw = &css[str_start..k];
                    if let Some(resolved) = resolve_css_ref(&base, raw) {
                        out.push_str(&css[last_copied..j]);
                        out.push('"');
                        push_escaped_url(&mut out, &resolved);
                        out.push('"');
                        last_copied = k + 1;
                    }
                    i = k + 1;
                    continue;
                }
            }
        }
        // Quoted URL items inside `image-set("a.webp" 1x, ...)` / `-webkit-image-set(...)`
        let fn_len = if i + 18 <= bytes.len()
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
        };
        if fn_len != 0 {
            let mut j = i + fn_len;
            let mut depth = 1usize;
            while j < bytes.len() && depth > 0 {
                let cj = bytes[j];
                if cj == b'(' {
                    depth += 1;
                    j += 1;
                } else if cj == b')' {
                    depth -= 1;
                    j += 1;
                } else if depth == 1 && (cj == b'"' || cj == b'\'') {
                    let q = cj;
                    let str_start = j + 1;
                    let mut k = str_start;
                    while k < bytes.len() && bytes[k] != q {
                        if bytes[k] == b'\\' && k + 1 < bytes.len() {
                            k += 2;
                        } else {
                            k += 1;
                        }
                    }
                    if k < bytes.len() {
                        let raw = &css[str_start..k];
                        if let Some(resolved) = resolve_css_ref(&base, raw) {
                            out.push_str(&css[last_copied..j]);
                            out.push('"');
                            push_escaped_url(&mut out, &resolved);
                            out.push('"');
                            last_copied = k + 1;
                        }
                        j = k + 1;
                    } else {
                        break;
                    }
                } else if cj == b'"' || cj == b'\'' {
                    let q = cj;
                    j += 1;
                    while j < bytes.len() && bytes[j] != q {
                        if bytes[j] == b'\\' && j + 1 < bytes.len() {
                            j += 2;
                        } else {
                            j += 1;
                        }
                    }
                    if j < bytes.len() {
                        j += 1;
                    }
                } else if depth == 1
                    && j + 4 <= bytes.len()
                    && bytes[j..j + 4].eq_ignore_ascii_case(b"url(")
                    && is_css_fn_boundary(bytes, j)
                {
                    if let Some((raw_arg, end_idx)) = parse_css_url_call(css, j + 4) {
                        if let Some(resolved) = resolve_css_ref(&base, &raw_arg) {
                            out.push_str(&css[last_copied..j]);
                            out.push_str("url(\"");
                            push_escaped_url(&mut out, &resolved);
                            out.push_str("\")");
                            last_copied = end_idx;
                            j = end_idx;
                            continue;
                        }
                    }
                    j += 1;
                } else {
                    j += 1;
                }
            }
            i = j;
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
            && (u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]])
                | 0x0020_2020)
                == u32::from_le_bytes(*b"url(")
            && is_css_fn_boundary(bytes, i)
        {
            if let Some((raw_arg, end_idx)) = parse_css_url_call(css, i + 4) {
                if let Some(resolved) = resolve_css_ref(&base, &raw_arg) {
                    out.push_str(&css[last_copied..i]);
                    out.push_str("url(\"");
                    push_escaped_url(&mut out, &resolved);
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

fn new_style_node(css: &str, src: &str, media: Option<&str>) -> Handle {
    let name = QualName::new(None, ns!(html), local_name!("style"));
    let mut attrs = vec![Attribute {
        name: QualName::new(None, ns!(), "data-ready-src".into()),
        value: StrTendril::from(src),
    }];
    if let Some(m) = media.map(str::trim).filter(|m| !m.is_empty()) {
        attrs.push(Attribute {
            name: QualName::new(None, ns!(), "media".into()),
            value: StrTendril::from(m),
        });
    }
    let node = Node::new(NodeData::Element {
        name,
        attrs: RefCell::new(attrs),
        template_contents: RefCell::new(None),
        mathml_annotation_xml_integration_point: false,
    });
    let absolutized = absolutize_css_urls(css, src);
    // A literal "</style" in the sheet would end the element early.
    let safe = if !absolutized.contains("</")
        || (!absolutized.contains("</style") && !absolutized.contains("</STYLE"))
    {
        absolutized
    } else {
        absolutized
            .replace("</style", "<\\/style")
            .replace("</STYLE", "<\\/STYLE")
    };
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

pub(crate) fn json_str(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    out.reserve(bytes.len() + 2);
    out.push(b'"');
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        let esc: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            0..=0x1f => {
                if i > start {
                    out.extend_from_slice(&bytes[start..i]);
                }
                const HEX: &[u8; 16] = b"0123456789abcdef";
                let v = b as usize;
                out.extend_from_slice(&[b'\\', b'u', b'0', b'0', HEX[v >> 4], HEX[v & 0x0f]]);
                i += 1;
                start = i;
                continue;
            }
            _ => {
                i += 1;
                continue;
            }
        };
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
        }
        out.extend_from_slice(esc);
        i += 1;
        start = i;
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
    out.push(b'"');
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = vec![0u8; bytes.len() * 2];
    for (i, &b) in bytes.iter().enumerate() {
        out[i * 2] = HEX[(b >> 4) as usize];
        out[i * 2 + 1] = HEX[(b & 0x0f) as usize];
    }
    // SAFETY: HEX contains only ASCII hex digits.
    unsafe { String::from_utf8_unchecked(out) }
}

/// `SHA-256(snapshot || 0x00 || state)`, the digest `verifyReadyBundle` checks.
pub fn bundle_digest(snapshot: &[u8], state: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(snapshot);
    h.update([0u8]);
    h.update(state);
    hex(&h.finalize())
}

pub(crate) fn elapsed_ms(start: Instant) -> u32 {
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
        if is_tag(n, "link") && has_attr(n, "href") && !is_skipped_stylesheet_link(n) {
            let is_style = if let NodeData::Element { attrs, .. } = &n.data {
                attrs
                    .borrow()
                    .iter()
                    .find(|a| &*a.name.local == "rel")
                    .is_some_and(|a| {
                        a.value
                            .split_ascii_whitespace()
                            .any(|t| t.len() == 10 && t.eq_ignore_ascii_case("stylesheet"))
                    })
            } else {
                false
            };
            if is_style {
                links.push(n.clone());
            }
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
            deadline: Some(deadline),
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
        let css = match std::str::from_utf8(&resp.body) {
            Ok(s) => std::borrow::Cow::Borrowed(s),
            Err(_) => String::from_utf8_lossy(&resp.body),
        };
        let base_src = if resp.final_url.is_empty() {
            abs.as_str()
        } else {
            resp.final_url.as_str()
        };
        let media = attr_of(link, "media");
        if let Some(parent) = parent_of(link) {
            replace_child(&parent, link, new_style_node(&css, base_src, media.as_deref()));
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
        input.html.len(),
        start,
    )
}

pub(crate) fn resolve_attr_url(page: &Url, raw: &str) -> Option<String> {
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
    let raw_mime = content_type
        .split_once(';')
        .map_or(content_type, |(head, _)| head)
        .trim();
    if raw_mime.len() < 6 || !raw_mime.as_bytes()[..6].eq_ignore_ascii_case(b"image/") {
        return None;
    }
    let b64_len = (bytes.len() + 2) / 3 * 4;
    let mut out = String::with_capacity(5 + raw_mime.len() + 8 + b64_len);
    out.push_str("data:");
    let mime_start = out.len();
    out.push_str(raw_mime);
    if raw_mime.bytes().any(|b| b.is_ascii_uppercase()) {
        out[mime_start..].make_ascii_lowercase();
    }
    out.push_str(";base64,");
    B64.encode_string(bytes, &mut out);
    Some(out)
}

/// Parse HTML and inline bundled stylesheets (within `MAX_INLINED_CSS_BYTES`) + eager images/icons.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_bundled_dom(
    url: &str,
    html: &[u8],
    bundled_css: &[(String, String, Vec<u8>)],
    bundled_images: &[(String, String, Vec<u8>)],
) -> Result<(RcDom, u32), Fallback> {
    if html.len() > MAX_INPUT_HTML_BYTES {
        return Err(Fallback::InputTooLarge);
    }
    let Ok(page) = Url::parse(url) else {
        return Err(Fallback::Unsupported("bad url".into()));
    };

    let dom = parse_document(RcDom::default(), ParseOpts::default())
        .from_utf8()
        .one(html);
    let root = dom.document.clone();

    let mut nodes = 0usize;
    walk(&root, &mut |_| nodes += 1);
    if nodes > MAX_DOM_NODES {
        return Err(Fallback::TooManyNodes);
    }

    let mut css_map: HashMap<&str, (&str, &[u8])> = HashMap::with_capacity(bundled_css.len());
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
    walk(&root, &mut |n| {
        let NodeData::Element { name, attrs, .. } = &n.data else {
            return;
        };
        if &*name.local == "link" {
            let borrowed = attrs.borrow();
            if !borrowed.iter().any(|a| &*a.name.local == "href") {
                return;
            }
            if let Some(rel_attr) = borrowed.iter().find(|a| &*a.name.local == "rel") {
                let mut is_style = false;
                let mut is_icon = false;
                for t in rel_attr.value.split_ascii_whitespace() {
                    match t.len() {
                        10 if t.eq_ignore_ascii_case("stylesheet") => {
                            is_style = true;
                            break;
                        }
                        4 if t.eq_ignore_ascii_case("icon") => is_icon = true,
                        8 if t.eq_ignore_ascii_case("shortcut") => is_icon = true,
                        _ => {}
                    }
                }
                if is_style {
                    if !is_skipped_stylesheet_link(n) {
                        style_links.push(n.clone());
                    }
                } else if is_icon {
                    icon_links.push(n.clone());
                }
            }
        } else if &*name.local == "img" {
            imgs.push(n.clone());
        }
    });

    // Prioritize `@font-face` stylesheets so typography declarations land inline before byte budget caps.
    let mut font_links: Vec<(Handle, &str, &[u8])> = Vec::new();
    let mut regular_links: Vec<(Handle, &str, &[u8])> = Vec::new();
    for link in style_links.into_iter().take(MAX_STYLESHEETS) {
        let Some(href) = attr_of(&link, "href") else { continue };
        let Some(resolved) = resolve_attr_url(&page, &href) else { continue };
        let Some(&(base_src, body)) = css_map.get(resolved.as_str()) else { continue };
        let has_font_face = if body.len() >= 10 {
            let limit = body.len() - 10;
            let mut pos = 0usize;
            let mut found = false;
            while pos <= limit {
                let Some(rel) = body[pos..=limit].iter().position(|&b| b == b'@') else {
                    break;
                };
                let at = pos + rel;
                if body[at + 1..at + 10].eq_ignore_ascii_case(b"font-face") {
                    found = true;
                    break;
                }
                pos = at + 1;
            }
            found
        } else {
            false
        };
        if has_font_face {
            font_links.push((link, base_src, body));
        } else {
            regular_links.push((link, base_src, body));
        }
    }

    let mut inlined = 0u32;
    let mut inlined_css_bytes = 0usize;
    let css_budget = MAX_INLINED_CSS_BYTES.min(html.len().saturating_mul(6).max(64 * 1024));
    for (link, base_src, body) in font_links.into_iter().chain(regular_links) {
        if inlined_css_bytes.saturating_add(body.len()) > css_budget {
            continue;
        }
        let css = match std::str::from_utf8(body) {
            Ok(s) => std::borrow::Cow::Borrowed(s),
            Err(_) => String::from_utf8_lossy(body),
        };
        let media = attr_of(&link, "media");
        if let Some(parent) = parent_of(&link) {
            inlined_css_bytes += body.len();
            replace_child(&parent, &link, new_style_node(&css, base_src, media.as_deref()));
            inlined += 1;
        }
    }

    let mut images_inlined = 0usize;
    for img in imgs {
        if images_inlined >= MAX_INLINE_IMAGES {
            break;
        }
        let candidate = if let NodeData::Element { attrs, .. } = &img.data {
            let borrowed = attrs.borrow();
            let mut found: Option<&str> = None;
            for name in ["data-src", "data-lazy-src", "src"] {
                if let Some(a) = borrowed.iter().find(|a| &*a.name.local == name) {
                    found = Some(&*a.value);
                    break;
                }
            }
            found.map(str::to_owned)
        } else {
            None
        };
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

    Ok((dom, inlined))
}

/// Build a Tier 0 `ReadyBundle` using already-fetched HTML + bundled CSS/image payloads
/// (zero extra upstream HTTP requests) so frame 0 paints full real styles, fonts, and images.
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
    let (dom, inlined) = match prepare_bundled_dom(url, html, bundled_css, bundled_images) {
        Ok(ok) => ok,
        Err(reason) => {
            return CaptureOutcome::Fallback {
                reason,
                elapsed_ms: elapsed_ms(start),
            };
        }
    };

    finalize_tree_bundle(
        dom.document.clone(),
        rule,
        url,
        viewport_width,
        user_agent,
        color_scheme,
        now_ms,
        inlined,
        html.len(),
        start,
    )
}

pub(crate) struct SsrStatePayload<'a> {
    pub executed_scripts: &'a [String],
    pub globals_json: &'a str,
    pub local_storage_json: &'a str,
    pub session_storage_json: &'a str,
    pub cookies: &'a [String],
    pub pending_timers_json: &'a str,
    pub heap_json: Option<&'a str>,
    pub ssr_ms: u32,
    pub scripts_executed: u32,
    pub dom_mutations: u32,
    pub has_ssr_fired: bool,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn finalize_tree_bundle(
    root: Handle,
    rule: &ReadyRule,
    url: &str,
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
    inlined: u32,
    raw_html_len: usize,
    start: Instant,
) -> CaptureOutcome {
    let empty_scripts: [String; 0] = [];
    let empty_cookies: [String; 0] = [];
    let state = SsrStatePayload {
        executed_scripts: &empty_scripts,
        globals_json: "{}",
        local_storage_json: "{}",
        session_storage_json: "{}",
        cookies: &empty_cookies,
        pending_timers_json: "[]",
        heap_json: None,
        ssr_ms: elapsed_ms(start),
        scripts_executed: 0,
        dom_mutations: 0,
        has_ssr_fired: false,
    };
    finalize_tree_bundle_with_state_and_raw_len(
        root,
        rule,
        url,
        viewport_width,
        user_agent,
        color_scheme,
        now_ms,
        inlined,
        raw_html_len,
        start,
        &state,
    )
}

#[allow(clippy::too_many_arguments)]
#[allow(dead_code)]
pub(crate) fn finalize_tree_bundle_with_state(
    root: Handle,
    rule: &ReadyRule,
    url: &str,
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
    inlined: u32,
    start: Instant,
    ssr: &SsrStatePayload<'_>,
) -> CaptureOutcome {
    finalize_tree_bundle_with_state_and_raw_len(
        root,
        rule,
        url,
        viewport_width,
        user_agent,
        color_scheme,
        now_ms,
        inlined,
        0,
        start,
        ssr,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn finalize_tree_bundle_with_state_and_raw_len(
    root: Handle,
    rule: &ReadyRule,
    url: &str,
    viewport_width: u32,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
    inlined: u32,
    raw_html_len: usize,
    start: Instant,
    ssr: &SsrStatePayload<'_>,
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
    // Keep firedBy within the strict protocol set (`selector`, `expr`, `networkIdle`, `load`).
    let _ = ssr.has_ssr_fired;
    if rule.network_idle_ms.is_some() {
        fired_by.push("networkIdle");
    }
    if fired_by.is_empty() {
        fired_by.push("load");
    }

    let node_count = sanitize_tree(&root);

    // Stamp the root the way the TypeScript snapshot does.
    walk(&root, &mut |n| {
        if is_tag(n, "html") {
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
    walk(&root, &mut |n| {
        let NodeData::Element { name, .. } = &n.data else {
            return;
        };
        match &*name.local {
            "title" if title.is_empty() => {
                let t = text_content(n);
                let trimmed = t.trim();
                title = if trimmed.len() == t.len() {
                    t
                } else {
                    trimmed.to_string()
                };
            }
            "style" => {
                // Skip edge-inlined `<style data-ready-src>` nodes so their CSS is not
                // duplicated verbatim in both `html` and `inlineStyles`.
                if !has_attr(n, "data-ready-src") {
                    let t = text_content(n);
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        styles.push(if trimmed.len() == t.len() {
                            t
                        } else {
                            trimmed.to_string()
                        });
                    }
                }
            }
            "meta" => {
                if let Some(meta_name) = attr_of(n, "name") {
                    let mname = meta_name.trim();
                    if mname.len() == 11
                        && mname.eq_ignore_ascii_case("theme-color")
                        && theme_color.is_none()
                    {
                        if let Some(c) = attr_of(n, "content") {
                            let trimmed = c.trim();
                            if !trimmed.is_empty() {
                                theme_color = Some(trimmed.to_owned());
                            }
                        }
                    } else if mname.len() == 12
                        && mname.eq_ignore_ascii_case("color-scheme")
                        && color_scheme_meta.is_none()
                    {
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
        }
    });
    let doc_el = root
        .children
        .borrow()
        .iter()
        .find(|c| is_tag(c, "html"))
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
    let inlined_cap = raw_html_len
        .saturating_add(MAX_INLINED_SNAPSHOT_BYTES)
        .min(MAX_SNAPSHOT_BYTES);
    if html_out.len() > MAX_SNAPSHOT_BYTES || (inlined > 0 && html_out.len() > inlined_cap) {
        return fb(Fallback::SnapshotTooLarge);
    }
    let html_str = match std::str::from_utf8(&html_out) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(&html_out),
    };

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
    snapshot.extend_from_slice(b",\"executedScripts\":[");
    for (i, key) in ssr.executed_scripts.iter().enumerate() {
        if i > 0 {
            snapshot.push(b',');
        }
        json_str(&mut snapshot, key);
    }
    snapshot.extend_from_slice(b"],\"inlineStyles\":[");
    for (i, s) in styles.iter().enumerate() {
        if i > 0 {
            snapshot.push(b',');
        }
        json_str(&mut snapshot, s);
    }
    #[inline]
    fn push_u64_dec(out: &mut Vec<u8>, mut v: u64) {
        let mut buf = [0u8; 20];
        let mut i = buf.len();
        if v == 0 {
            i -= 1;
            buf[i] = b'0';
        } else {
            while v > 0 {
                i -= 1;
                buf[i] = b'0' + (v % 10) as u8;
                v /= 10;
            }
        }
        out.extend_from_slice(&buf[i..]);
    }
    snapshot.extend_from_slice(b"],\"ssrNodeCount\":");
    push_u64_dec(&mut snapshot, node_count as u64);
    snapshot.push(b'}');

    let mut state: Vec<u8> = Vec::with_capacity(512);
    state.extend_from_slice(b"{\"version\":1,\"executedScripts\":[");
    for (i, key) in ssr.executed_scripts.iter().enumerate() {
        if i > 0 {
            state.push(b',');
        }
        json_str(&mut state, key);
    }
    state.extend_from_slice(b"],\"globals\":");
    state.extend_from_slice(ssr.globals_json.as_bytes());
    state.extend_from_slice(b",\"storage\":{\"localStorage\":");
    state.extend_from_slice(ssr.local_storage_json.as_bytes());
    state.extend_from_slice(b",\"sessionStorage\":");
    state.extend_from_slice(ssr.session_storage_json.as_bytes());
    state.extend_from_slice(b"},\"cookies\":[");
    for (i, c) in ssr.cookies.iter().enumerate() {
        if i > 0 {
            state.push(b',');
        }
        json_str(&mut state, c);
    }
    state.extend_from_slice(b"],\"pendingTimers\":");
    state.extend_from_slice(ssr.pending_timers_json.as_bytes());
    if let Some(heap) = ssr.heap_json {
        state.extend_from_slice(b",\"heap\":");
        state.extend_from_slice(heap.as_bytes());
    }
    state.extend_from_slice(b",\"stats\":{\"ssrMs\":");
    push_u64_dec(&mut state, ssr.ssr_ms);
    state.extend_from_slice(b",\"scriptsExecuted\":");
    push_u64_dec(&mut state, ssr.scripts_executed as u64);
    state.extend_from_slice(b",\"domMutations\":");
    push_u64_dec(&mut state, ssr.dom_mutations as u64);
    state.extend_from_slice(b"}}");
    if snapshot.len() > MAX_SNAPSHOT_BYTES
        || state.len() > MAX_STATE_BYTES
        || (inlined > 0 && snapshot.len() > inlined_cap)
    {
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
    let mut ready: Vec<u8> = Vec::with_capacity(192 + meta.digest_hex.len());
    ready.extend_from_slice(b"{\"version\":");
    push_u64_dec(&mut ready, READY_STATE_VERSION as u64);
    ready.extend_from_slice(b",\"rule\":");
    json_str(&mut ready, meta.rule);
    ready.extend_from_slice(b",\"firedBy\":[");
    for (i, f) in fired_by.iter().enumerate() {
        if i > 0 {
            ready.push(b',');
        }
        json_str(&mut ready, f);
    }
    ready.extend_from_slice(b"],\"elapsedMs\":");
    push_u64_dec(&mut ready, meta.elapsed_ms);
    ready.extend_from_slice(b",\"nodeCount\":");
    push_u64_dec(&mut ready, meta.node_count as u64);
    ready.extend_from_slice(if meta.single_use {
        b",\"singleUse\":true,\"capturedAt\":"
    } else {
        b",\"singleUse\":false,\"capturedAt\":"
    });
    push_u64_dec(&mut ready, meta.captured_at_ms);
    ready.extend_from_slice(b",\"ttlMs\":");
    push_u64_dec(&mut ready, meta.ttl_ms);
    ready.extend_from_slice(b",\"digest\":\"");
    ready.extend_from_slice(meta.digest_hex.as_bytes());
    ready.extend_from_slice(b"\"}");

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
    let mut out = Vec::with_capacity(b.snapshot_json.len() + 256);
    for e in bundle_entries(url, b) {
        crate::wire::encode_response_frame_into(&mut out, &e, resp_key);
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
            deadline: None,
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
    fn bundled_ready_inlines_css_and_eager_images_without_fake_shells() {
        let yt_rule = match_exact_ready_rule(DEFAULT_RULES, "https://www.youtube.com/").unwrap();
        let html = br#"<html><head><title>YouTube</title><link rel="stylesheet" href="/s.css"><link rel="icon" href="/fav.png"></head><body><img loading="lazy" data-src="/thumb.png" srcset="/thumb2.png 2x"><div id="app"></div></body></html>"#;
        let css = vec![("https://www.youtube.com/s.css".into(), b"body{color:#fff}".to_vec())];
        let imgs = vec![
            ("https://www.youtube.com/thumb.png".into(), "image/png".into(), b"\x89PNG\r\n\x1a\nYT".to_vec()),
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
        assert!(!snap.contains("stomp-yt-ready-shell"));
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
    fn duckduckgo_serp_urls_do_not_match_duckduckgo_home() {
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://duckduckgo.com/").map(|r| r.name),
            Some("duckduckgo-home")
        );
        assert_eq!(
            match_rule(DEFAULT_RULES, "https://duckduckgo.com/").map(|r| r.name),
            Some("duckduckgo-home")
        );
        assert_eq!(
            match_exact_ready_rule(DEFAULT_RULES, "https://duckduckgo.com/?t=h_").map(|r| r.name),
            Some("duckduckgo-home")
        );
        for serp_url in [
            "https://duckduckgo.com/?q=tiktok",
            "https://duckduckgo.com/?ia=web",
            "https://duckduckgo.com/?Q=tiktok",
            "https://duckduckgo.com/?q=",
            "https://duckduckgo.com/?t=h_&q=test&ia=web",
            "https://duckduckgo.com/search?q=test",
        ] {
            assert!(
                match_exact_ready_rule(DEFAULT_RULES, serp_url).is_none(),
                "exact matcher matched SERP URL: {serp_url}"
            );
            assert!(
                match_rule(DEFAULT_RULES, serp_url).is_none(),
                "prefix matcher matched SERP URL: {serp_url}"
            );
        }
    }

    #[test]
    fn inlined_snapshot_bloat_cap_falls_back_and_skips_duplicate_inline_styles() {
        let rule = match_exact_ready_rule(DEFAULT_RULES, "https://www.youtube.com/").unwrap();
        // 33 KB HTML with one small inlined stylesheet + oversized inline image data URI
        // must fall back cleanly instead of emitting a bloated snapshot.
        let mut html = String::from("<html><head><link rel=\"stylesheet\" href=\"/a.css\"></head><body>");
        html.push_str(&"a".repeat(33 * 1024));
        html.push_str("<img src=\"/big.png\"></body></html>");
        let css = vec![("https://www.youtube.com/a.css".into(), b"body{color:red}".to_vec())];
        // Normal snapshot must not duplicate `<style data-ready-src>` in `inlineStyles`.
        let small = ready(capture_bundled_ready(
            rule,
            "https://www.youtube.com/",
            html.as_bytes(),
            &css,
            &[],
            1280,
            "Chrome/134",
            1,
        ));
        let snap = String::from_utf8(small.snapshot_json).unwrap();
        assert!(snap.contains("data-ready-src"));
        assert!(snap.contains("\"inlineStyles\":[]"));

        // Over MAX_INLINED_SNAPSHOT_BYTES after inlining several 96 KiB data-URI images.
        let mut bloat_html = String::from("<html><head><link rel=\"stylesheet\" href=\"/a.css\"></head><body>");
        let mut imgs = Vec::new();
        for i in 0..8 {
            let u = format!("https://www.youtube.com/img{i}.png");
            bloat_html.push_str(&format!("<img src=\"/img{i}.png\">"));
            imgs.push((u, "image/png".into(), vec![b'P'; 90 * 1024]));
        }
        bloat_html.push_str("</body></html>");
        match capture_bundled_ready(
            rule,
            "https://www.youtube.com/",
            bloat_html.as_bytes(),
            &css,
            &imgs,
            1280,
            "Chrome/134",
            1,
        ) {
            CaptureOutcome::Fallback { reason, .. } => assert_eq!(reason, Fallback::SnapshotTooLarge),
            _ => panic!("expected SnapshotTooLarge fallback on bloated inlined snapshot"),
        }
    }
}
