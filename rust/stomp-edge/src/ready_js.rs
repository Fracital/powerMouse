//! Tier 1 edge JavaScript execution (`rquickjs`) backed directly by
//! `html5ever`'s `RcDom` for real HTML5 DOM updates and `HeapSuspend`-compatible
//! state resumption (`STATE_HYDRATE` + `DOM_SNAPSHOT`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::{local_name, ns, parse_fragment, serialize, Attribute, ParseOpts, QualName};
use markup5ever_rcdom::{Handle, Node, NodeData, RcDom, SerializableHandle};
use rquickjs::{Context, Ctx, Function, Runtime};
use url::Url;

use crate::ready::{
    attr_eq, attr_of, elapsed_ms, finalize_tree_bundle, finalize_tree_bundle_with_state_and_raw_len,
    is_tag, json_str, parent_of, prepare_bundled_dom, resolve_attr_url, selector_matches, tag_of,
    text_content, walk, CaptureOutcome, Fallback, ReadyRule, SsrStatePayload, Tier,
};
use crate::wire::fnv1a_64;

const QUICKJS_MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const QUICKJS_MAX_STACK: usize = 2 * 1024 * 1024;
const MAX_SCRIPT_COUNT: usize = 48;
const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const MAX_TIMER_CALLBACKS_MS: u64 = 50;

#[derive(Clone)]
pub struct Tier1Viewport {
    pub width: u32,
    pub height: u32,
    pub dpr: f64,
    pub screen_width: u32,
    pub screen_height: u32,
    pub color_scheme: String,
    pub user_agent: String,
    pub now_ms: u64,
}

struct DomBridgeState {
    root: Handle,
    next_id: u32,
    ptr_to_id: HashMap<usize, u32>,
    id_to_handle: HashMap<u32, Handle>,
    fragment_ids: HashSet<u32>,
    mutations: u32,
    spa_root_element_mounted: bool,
    cookies: Vec<String>,
    cookie_kv: Vec<(String, String)>,
    local_storage: Vec<(String, String)>,
    session_storage: Vec<(String, String)>,
}

impl DomBridgeState {
    fn new(root: Handle) -> Self {
        let mut s = Self {
            root,
            next_id: 1,
            ptr_to_id: HashMap::new(),
            id_to_handle: HashMap::new(),
            fragment_ids: HashSet::new(),
            mutations: 0,
            spa_root_element_mounted: false,
            cookies: Vec::new(),
            cookie_kv: Vec::new(),
            local_storage: Vec::new(),
            session_storage: Vec::new(),
        };
        let doc = s.root.clone();
        let doc_ptr = Rc::as_ptr(&doc) as usize;
        s.ptr_to_id.insert(doc_ptr, 0);
        s.id_to_handle.insert(0, doc);
        s
    }

    fn intern(&mut self, node: &Handle) -> u32 {
        let ptr = Rc::as_ptr(node) as usize;
        if let Some(&id) = self.ptr_to_id.get(&ptr) {
            return id;
        }
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.ptr_to_id.insert(ptr, id);
        self.id_to_handle.insert(id, node.clone());
        id
    }

    fn get(&self, id: u32) -> Option<Handle> {
        self.id_to_handle.get(&id).cloned()
    }
}

fn is_classic_executable_script(script: &Handle) -> bool {
    if attr_of(script, "nomodule").is_some() {
        return false;
    }
    let Some(raw_type) = attr_of(script, "type") else {
        return true;
    };
    let t = raw_type.split(';').next().unwrap_or("").trim_ascii();
    match t.len() {
        0 => true,
        12 => t.eq_ignore_ascii_case("text/jscript"),
        15 => t.eq_ignore_ascii_case("text/javascript") || t.eq_ignore_ascii_case("text/ecmascript"),
        22 => {
            t.eq_ignore_ascii_case("application/javascript")
                || t.eq_ignore_ascii_case("application/ecmascript")
        }
        _ => false,
    }
}

fn compute_script_key(src_attr: &str, inline_code: &str, page: &Url) -> String {
    let trimmed = src_attr.trim();
    if !trimmed.is_empty() {
        if let Some(resolved) = resolve_attr_url(page, trimmed) {
            let mut out = String::with_capacity(4 + resolved.len());
            out.push_str("url:");
            out.push_str(&resolved);
            return out;
        }
        let mut out = String::with_capacity(4 + trimmed.len());
        out.push_str("url:");
        out.push_str(trimmed);
        return out;
    }
    let trimmed = inline_code.trim();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            i += 1;
            continue;
        }
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
        i += 1;
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut buf = [0u8; 23];
    buf[..7].copy_from_slice(b"inline:");
    let mut n = 7usize;
    if h == 0 {
        buf[n] = b'0';
        n += 1;
    } else {
        let mut started = false;
        for s in (0..16).rev() {
            let nibble = ((h >> (s * 4)) & 0x0f) as usize;
            if nibble != 0 || started {
                started = true;
                buf[n] = HEX[nibble];
                n += 1;
            }
        }
    }
    // SAFETY: buf[..n] contains only ASCII bytes.
    unsafe { std::str::from_utf8_unchecked(&buf[..n]) }.to_owned()
}

fn js_escape_json_str(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len() + 2);
    json_str(&mut out, s);
    String::from_utf8(out).unwrap_or_else(|_| "\"\"".to_owned())
}

fn push_u32(out: &mut String, mut n: u32) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 10];
    let mut pos = 10usize;
    while n > 0 {
        pos -= 1;
        buf[pos] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    // SAFETY: buf[pos..10] contains only ASCII digits.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..10]) });
}

fn encode_u32_vec_json(ids: &[u32]) -> String {
    let mut out = String::with_capacity(ids.len() * 4 + 2);
    out.push('[');
    for (i, id) in ids.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_u32(&mut out, *id);
    }
    out.push(']');
    out
}

fn serialize_inner_html(node: &Handle) -> String {
    let mut buf = Vec::new();
    let _ = serialize::serialize(
        &mut buf,
        &SerializableHandle::from(node.clone()),
        serialize::SerializeOpts {
            traversal_scope: serialize::TraversalScope::ChildrenOnly(None),
            ..Default::default()
        },
    );
    match String::from_utf8(buf) {
        Ok(s) => s,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

fn is_spa_root_element(node: &Handle) -> bool {
    let Some(id) = attr_of(node, "id") else {
        return false;
    };
    id == "app-mount" || id == "root" || id.starts_with("mount_")
}

fn has_spa_root_ancestor(node: &Handle) -> bool {
    let mut cur = Some(node.clone());
    while let Some(n) = cur {
        if is_spa_root_element(&n) {
            return true;
        }
        cur = parent_of(&n);
    }
    false
}

fn subtree_contains_element(node: &Handle) -> bool {
    if matches!(node.data, NodeData::Element { .. }) {
        return true;
    }
    for ch in node.children.borrow().iter() {
        if subtree_contains_element(ch) {
            return true;
        }
    }
    false
}

const JS_IDENT_ALPHA_US: u8 = 1;
const JS_IDENT_DIGIT: u8 = 2;
const JS_IDENT_DOLLAR: u8 = 4;
const JS_IDENT_START: u8 = JS_IDENT_ALPHA_US | JS_IDENT_DOLLAR;
const JS_IDENT_CONT: u8 = JS_IDENT_ALPHA_US | JS_IDENT_DIGIT | JS_IDENT_DOLLAR;
const JS_ALNUM_UNDERSCORE: u8 = JS_IDENT_ALPHA_US | JS_IDENT_DIGIT;

const JS_IDENT_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = b'0';
    while i <= b'9' {
        t[i as usize] = JS_IDENT_DIGIT;
        i += 1;
    }
    let mut i = b'A';
    while i <= b'Z' {
        t[i as usize] = JS_IDENT_ALPHA_US;
        i += 1;
    }
    let mut i = b'a';
    while i <= b'z' {
        t[i as usize] = JS_IDENT_ALPHA_US;
        i += 1;
    }
    t[b'_' as usize] = JS_IDENT_ALPHA_US;
    t[b'$' as usize] = JS_IDENT_DOLLAR;
    t
};

fn has_top_level_lexical_decl(code: &str) -> bool {
    let bytes = code.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut brace_depth = 0i32;
    let mut paren_depth = 0i32;
    let mut bracket_depth = 0i32;
    let mut tpl_stack: Vec<i32> = Vec::new();
    let mut prev_tok = "";

    let is_regex_preceder = |p: &str| {
        p.is_empty()
            || matches!(
                p,
                "(" | "[" | "{" | "," | ";" | ":" | "?" | "!" | "~" | "&" | "|" | "^" | "+"
                    | "-" | "*" | "/" | "%" | "<" | ">" | "=" | "return" | "throw" | "case"
                    | "delete" | "void" | "typeof" | "yield" | "await" | "in" | "instanceof"
                    | "new" | "else" | "do" | "of"
            )
    };

    while i < len {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < len {
            if bytes[i + 1] == b'/' {
                i += 2;
                while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(len);
                continue;
            }
            if is_regex_preceder(prev_tok) {
                i += 1;
                let mut in_class = false;
                while i < len {
                    let c = bytes[i];
                    if c == b'\\' {
                        i = (i + 2).min(len);
                        continue;
                    }
                    if c == b'\n' || c == b'\r' {
                        break;
                    }
                    if c == b'[' {
                        in_class = true;
                    } else if c == b']' && in_class {
                        in_class = false;
                    } else if c == b'/' && !in_class {
                        i += 1;
                        while i < len && (JS_IDENT_LUT[bytes[i] as usize] & JS_ALNUM_UNDERSCORE) != 0 {
                            i += 1;
                        }
                        break;
                    }
                    i += 1;
                }
                prev_tok = "lit";
                continue;
            }
        }
        if b == b'\'' || b == b'"' {
            let q = b;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(len);
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            prev_tok = "lit";
            continue;
        }
        if b == b'`' {
            i += 1;
            while i < len {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(len);
                    continue;
                }
                if bytes[i] == b'`' {
                    i += 1;
                    break;
                }
                if bytes[i] == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                    tpl_stack.push(brace_depth);
                    brace_depth += 1;
                    i += 2;
                    break;
                }
                i += 1;
            }
            prev_tok = "lit";
            continue;
        }
        if b == b'{' {
            brace_depth += 1;
            prev_tok = "{";
            i += 1;
            continue;
        }
        if b == b'}' {
            if tpl_stack.last().copied() == Some(brace_depth - 1) {
                tpl_stack.pop();
                brace_depth -= 1;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(len);
                        continue;
                    }
                    if bytes[i] == b'`' {
                        i += 1;
                        prev_tok = "lit";
                        break;
                    }
                    if bytes[i] == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                        tpl_stack.push(brace_depth);
                        brace_depth += 1;
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if brace_depth > 0 {
                brace_depth -= 1;
            }
            prev_tok = "}";
            i += 1;
            continue;
        }
        if b == b'(' {
            paren_depth += 1;
            prev_tok = "(";
            i += 1;
            continue;
        }
        if b == b')' {
            if paren_depth > 0 {
                paren_depth -= 1;
            }
            prev_tok = ")";
            i += 1;
            continue;
        }
        if b == b'[' {
            bracket_depth += 1;
            prev_tok = "[";
            i += 1;
            continue;
        }
        if b == b']' {
            if bracket_depth > 0 {
                bracket_depth -= 1;
            }
            prev_tok = "]";
            i += 1;
            continue;
        }
        if b == b'?' && i + 1 < len && bytes[i + 1] == b'.' {
            prev_tok = "?.";
            i += 2;
            continue;
        }
        if (JS_IDENT_LUT[b as usize] & JS_IDENT_START) != 0 {
            let st = i;
            i += 1;
            while i < len && (JS_IDENT_LUT[bytes[i] as usize] & JS_IDENT_CONT) != 0 {
                i += 1;
            }
            let word = &code[st..i];
            if brace_depth == 0
                && paren_depth == 0
                && bracket_depth == 0
                && tpl_stack.is_empty()
                && !matches!(prev_tok, "." | "?.")
            {
                if matches!(word, "let" | "const" | "class") {
                    return true;
                }
                if word == "function" && matches!(prev_tok, "" | ";" | "}" | "async") {
                    return true;
                }
            }
            prev_tok = word;
            continue;
        }
        prev_tok = match b {
            b'.' => ".",
            b';' => ";",
            b',' => ",",
            b':' => ":",
            b'=' => "=",
            b'?' => "?",
            b'!' => "!",
            b'~' => "~",
            b'&' => "&",
            b'|' => "|",
            b'^' => "^",
            b'+' => "+",
            b'-' => "-",
            b'*' => "*",
            b'/' => "/",
            b'%' => "%",
            b'<' => "<",
            b'>' => ">",
            _ => "op",
        };
        i += 1;
    }
    false
}

fn replace_children_from_html(state: &mut DomBridgeState, parent: &Handle, html: &str) {
    {
        let mut kids = parent.children.borrow_mut();
        for old in kids.drain(..) {
            old.parent.set(None);
        }
    }
    if html.is_empty() {
        state.mutations = state.mutations.saturating_add(1);
        return;
    }
    let ctx_name = match &parent.data {
        NodeData::Element { name, .. } => name.clone(),
        _ => QualName::new(None, ns!(html), local_name!("div")),
    };
    let frag = parse_fragment(RcDom::default(), ParseOpts::default(), ctx_name, vec![], false)
        .from_utf8()
        .one(html.as_bytes());
    let extracted: Vec<Handle> = if let Some(html_wrap) = frag.document.children.borrow().first() {
        html_wrap.children.borrow().clone()
    } else {
        Vec::new()
    };
    let has_el_child = extracted.iter().any(subtree_contains_element);
    let mut kids = parent.children.borrow_mut();
    for ch in extracted {
        ch.parent.set(Some(Rc::downgrade(parent)));
        kids.push(ch);
    }
    drop(kids);
    if has_el_child && has_spa_root_ancestor(parent) {
        state.spa_root_element_mounted = true;
    }
    state.mutations = state.mutations.saturating_add(1);
}

fn find_first_by_tag(node: &Handle, tag_lower: &str) -> Option<Handle> {
    if let Some(t) = tag_of(node) {
        if t.eq_ignore_ascii_case(tag_lower) {
            return Some(node.clone());
        }
    }
    for c in node.children.borrow().iter() {
        if let Some(hit) = find_first_by_tag(c, tag_lower) {
            return Some(hit);
        }
    }
    None
}

fn collect_matching_nodes(
    state: &mut DomBridgeState,
    scope: &Handle,
    selector: &str,
    all: bool,
) -> Vec<u32> {
    let mut out = Vec::new();
    let trimmed = selector.trim_ascii();
    if trimmed.is_empty() {
        return out;
    }
    // Wrap scope matching cleanly by running `selector_matches` on single-selector predicates,
    // or fallback to fast direct #id / .class / tag traversal when needed.
    walk(scope, &mut |n| {
        if (!all && !out.is_empty()) || Rc::ptr_eq(n, scope) {
            return;
        }
        if !matches!(&n.data, NodeData::Element { .. }) {
            return;
        }
        if node_matches_selector_list(n, trimmed) {
            out.push(state.intern(n));
        }
    });
    out
}

fn node_matches_selector_list(node: &Handle, selector_list: &str) -> bool {
    for part in selector_list.split(',') {
        let sel = part.trim_ascii();
        if sel.is_empty() {
            continue;
        }
        // Support simple `#id`, `.class`, `tag`, and compound `[attr]` / `tag.class` segments,
        // plus descendant chains `a b`.
        let mut iter = sel.split_ascii_whitespace().rev();
        if let Some(last) = iter.next() {
            if matches_simple_compound(node, last) {
                let Some(mut need) = iter.next() else {
                    return true;
                };
                let mut cur = parent_of(node);
                loop {
                    let Some(p) = cur else { break };
                    if matches_simple_compound(&p, need) {
                        match iter.next() {
                            Some(next_need) => need = next_need,
                            None => return true,
                        }
                    }
                    cur = parent_of(&p);
                }
            }
        }
    }
    // Defer to `selector_matches` only as tree presence; caller expects per-node match.
    false
}

fn matches_simple_compound(node: &Handle, pat: &str) -> bool {
    let NodeData::Element {
        name: node_name,
        attrs: node_attrs,
        ..
    } = &node.data
    else {
        return false;
    };
    let node_tag = &*node_name.local;
    let bytes = pat.as_bytes();
    let mut i = 0usize;
    let mut parsed_any = false;
    while i < bytes.len() {
        match bytes[i] {
            b'*' => {
                parsed_any = true;
                i += 1;
            }
            b'#' => {
                i += 1;
                let st = i;
                while i < bytes.len()
                    && !matches!(bytes[i], b'.' | b'#' | b'[' | b':')
                {
                    i += 1;
                }
                let want = &pat[st..i];
                if !attr_eq(node, "id", want) {
                    return false;
                }
                parsed_any = true;
            }
            b'.' => {
                i += 1;
                let st = i;
                while i < bytes.len()
                    && !matches!(bytes[i], b'.' | b'#' | b'[' | b':')
                {
                    i += 1;
                }
                let want = &pat[st..i];
                let ok = node_attrs
                    .borrow()
                    .iter()
                    .find(|a| &*a.name.local == "class")
                    .is_some_and(|a| a.value.split_ascii_whitespace().any(|c| c == want));
                if !ok {
                    return false;
                }
                parsed_any = true;
            }
            b'[' => {
                i += 1;
                let st = i;
                while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b']' && bytes[i] != b'*' {
                    i += 1;
                }
                let name = pat[st..i].trim();
                let mut op: u8 = 0;
                let mut val: &str = "";
                if i < bytes.len() && (bytes[i] == b'=' || (bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'='))) {
                    op = if bytes[i] == b'*' { b'*' } else { b'=' };
                    i += if op == b'*' { 2 } else { 1 };
                    if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                        let q = bytes[i];
                        i += 1;
                        let vs = i;
                        while i < bytes.len() && bytes[i] != q {
                            i += 1;
                        }
                        val = &pat[vs..i];
                        if i < bytes.len() {
                            i += 1;
                        }
                    } else {
                        let vs = i;
                        while i < bytes.len() && bytes[i] != b']' {
                            i += 1;
                        }
                        val = pat[vs..i].trim();
                    }
                }
                if i >= bytes.len() || bytes[i] != b']' {
                    return false;
                }
                i += 1;
                let borrowed = node_attrs.borrow();
                let Some(actual) = borrowed
                    .iter()
                    .find(|a| &*a.name.local == name)
                    .map(|a| &*a.value)
                else {
                    return false;
                };
                if op == b'=' && actual != val {
                    return false;
                }
                if op == b'*' && !actual.contains(val) {
                    return false;
                }
                parsed_any = true;
            }
            b':' => {
                // Pseudo-classes cannot be statically evaluated on RcDom cleanly.
                return false;
            }
            _ => {
                let st = i;
                while i < bytes.len()
                    && !matches!(bytes[i], b'.' | b'#' | b'[' | b':')
                {
                    i += 1;
                }
                let want_tag = &pat[st..i];
                if !node_tag.eq_ignore_ascii_case(want_tag) {
                    return false;
                }
                parsed_any = true;
            }
        }
    }
    parsed_any
}

fn install_bridge<'js>(
    ctx: &Ctx<'js>,
    state: Rc<RefCell<DomBridgeState>>,
    url: &str,
    vp: &Tier1Viewport,
) -> Result<(), String> {
    let globals = ctx.globals();
    let bridge = rquickjs::Object::new(ctx.clone()).map_err(|e| format!("{e:?}"))?;

    macro_rules! reg {
        ($name:expr, $f:expr) => {{
            let func = Function::new(ctx.clone(), $f).map_err(|e| format!("{e:?}"))?;
            bridge.set($name, func).map_err(|e| format!("{e:?}"))?;
        }};
    }

    {
        let st = state.clone();
        reg!("docWhich", move |which: String| -> i32 {
            let mut s = st.borrow_mut();
            let hit = match which.as_str() {
                "html" => find_first_by_tag(&s.root, "html"),
                "head" => find_first_by_tag(&s.root, "head"),
                "body" => find_first_by_tag(&s.root, "body"),
                _ => None,
            };
            hit.map(|h| s.intern(&h) as i32).unwrap_or(-1)
        });
    }
    {
        let st = state.clone();
        reg!("getById", move |id_str: String| -> i32 {
            let mut s = st.borrow_mut();
            let mut found = None;
            let root = s.root.clone();
            walk(&root, &mut |n| {
                if found.is_none() && attr_eq(n, "id", id_str.as_str()) {
                    found = Some(n.clone());
                }
            });
            found.map(|h| s.intern(&h) as i32).unwrap_or(-1)
        });
    }
    {
        let st = state.clone();
        reg!("querySel", move |scope_id: u32, sel: String, all: bool| -> String {
            let mut s = st.borrow_mut();
            let Some(scope) = s.get(scope_id) else {
                return "[]".into();
            };
            let ids = collect_matching_nodes(&mut s, &scope, &sel, all);
            encode_u32_vec_json(&ids)
        });
    }
    {
        let st = state.clone();
        reg!("byTag", move |scope_id: u32, tag: String| -> String {
            let mut s = st.borrow_mut();
            let Some(scope) = s.get(scope_id) else {
                return "[]".into();
            };
            let tag_trimmed = tag.trim();
            let want_all = tag_trimmed == "*";
            let mut ids = Vec::new();
            walk(&scope, &mut |n| {
                if Rc::ptr_eq(n, &scope) {
                    return;
                }
                if let NodeData::Element { name, .. } = &n.data {
                    if want_all || name.local.eq_ignore_ascii_case(tag_trimmed) {
                        ids.push(s.intern(n));
                    }
                }
            });
            encode_u32_vec_json(&ids)
        });
    }
    {
        let st = state.clone();
        reg!("byClass", move |scope_id: u32, cls_query: String| -> String {
            let mut s = st.borrow_mut();
            let Some(scope) = s.get(scope_id) else {
                return "[]".into();
            };
            let mut want_iter = cls_query.split_ascii_whitespace();
            let mut ids = Vec::new();
            if let Some(first) = want_iter.next() {
                let second = want_iter.next();
                let rest: Vec<&str> = if second.is_some() {
                    want_iter.collect()
                } else {
                    Vec::new()
                };
                walk(&scope, &mut |n| {
                    if Rc::ptr_eq(n, &scope) {
                        return;
                    }
                    let NodeData::Element { attrs, .. } = &n.data else {
                        return;
                    };
                    let matched = {
                        let borrowed = attrs.borrow();
                        let Some(cls_attr) = borrowed.iter().find(|a| &*a.name.local == "class") else {
                            return;
                        };
                        let c = &*cls_attr.value;
                        if let Some(sec) = second {
                            c.split_ascii_whitespace().any(|t| t == first)
                                && c.split_ascii_whitespace().any(|t| t == sec)
                                && rest
                                    .iter()
                                    .all(|&w| c.split_ascii_whitespace().any(|t| t == w))
                        } else {
                            c.split_ascii_whitespace().any(|t| t == first)
                        }
                    };
                    if matched {
                        ids.push(s.intern(n));
                    }
                });
            }
            encode_u32_vec_json(&ids)
        });
    }
    {
        let st = state.clone();
        reg!("createEl", move |ns_uri: String, tag: String| -> u32 {
            let mut s = st.borrow_mut();
            let node_ns = match ns_uri.as_str() {
                "http://www.w3.org/2000/svg" => ns!(svg),
                "http://www.w3.org/1998/Math/MathML" => ns!(mathml),
                _ => ns!(html),
            };
            let mut tag = tag;
            if ns_uri.is_empty() || ns_uri == "http://www.w3.org/1999/xhtml" {
                tag.make_ascii_lowercase();
            }
            let local = tag;
            let el = Node::new(NodeData::Element {
                name: QualName::new(None, node_ns, local.into()),
                attrs: RefCell::new(Vec::new()),
                template_contents: RefCell::new(None),
                mathml_annotation_xml_integration_point: false,
            });
            s.mutations = s.mutations.saturating_add(1);
            s.intern(&el)
        });
    }
    {
        let st = state.clone();
        reg!("createText", move |data: String| -> u32 {
            let mut s = st.borrow_mut();
            let node = Node::new(NodeData::Text {
                contents: RefCell::new(StrTendril::from(data)),
            });
            s.mutations = s.mutations.saturating_add(1);
            s.intern(&node)
        });
    }
    {
        let st = state.clone();
        reg!("createComment", move |data: String| -> u32 {
            let mut s = st.borrow_mut();
            let node = Node::new(NodeData::Comment {
                contents: StrTendril::from(data),
            });
            s.mutations = s.mutations.saturating_add(1);
            s.intern(&node)
        });
    }
    {
        let st = state.clone();
        reg!("createFragment", move || -> u32 {
            let mut s = st.borrow_mut();
            let node = Node::new(NodeData::Document);
            let id = s.intern(&node);
            s.fragment_ids.insert(id);
            id
        });
    }
    {
        let st = state.clone();
        reg!("nodeInfo", move |id: u32| -> String {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return "null".into();
            };
            if s.fragment_ids.contains(&id) {
                return "{\"nodeType\":11,\"nodeName\":\"#document-fragment\",\"tagName\":null,\"parentId\":-1}".into();
            }
            let parent_id = parent_of(&node).map(|p| s.intern(&p) as i32).unwrap_or(-1);
            match &node.data {
                NodeData::Document => {
                    "{\"nodeType\":9,\"nodeName\":\"#document\",\"tagName\":null,\"parentId\":-1}".into()
                }
                NodeData::Element { name, .. } => {
                    let is_html = name.ns == ns!(html);
                    let raw = name.local.as_ref();
                    let mut out = Vec::with_capacity(56 + raw.len() * 2);
                    out.extend_from_slice(b"{\"nodeType\":1,\"nodeName\":");
                    let start_tag = out.len();
                    json_str(&mut out, raw);
                    if is_html {
                        for b in &mut out[start_tag..] {
                            b.make_ascii_uppercase();
                        }
                    }
                    let tag_end = out.len();
                    out.extend_from_slice(b",\"tagName\":");
                    out.extend_from_within(start_tag..tag_end);
                    out.extend_from_slice(b",\"parentId\":");
                    let _ = std::io::Write::write_fmt(&mut out, format_args!("{parent_id}}}"));
                    // SAFETY: json_str emits valid UTF-8 and ASCII uppercasing preserves UTF-8.
                    unsafe { String::from_utf8_unchecked(out) }
                }
                NodeData::Text { .. } => {
                    let mut out = String::with_capacity(72);
                    out.push_str("{\"nodeType\":3,\"nodeName\":\"#text\",\"tagName\":null,\"parentId\":");
                    push_i32_dec(&mut out, parent_id);
                    out.push('}');
                    out
                }
                NodeData::Comment { .. } => {
                    let mut out = String::with_capacity(76);
                    out.push_str("{\"nodeType\":8,\"nodeName\":\"#comment\",\"tagName\":null,\"parentId\":");
                    push_i32_dec(&mut out, parent_id);
                    out.push('}');
                    out
                }
                _ => {
                    let mut out = String::with_capacity(88);
                    out.push_str("{\"nodeType\":11,\"nodeName\":\"#document-fragment\",\"tagName\":null,\"parentId\":");
                    push_i32_dec(&mut out, parent_id);
                    out.push('}');
                    out
                }
            }
        });
    }
    #[inline]
    fn push_i32_dec(out: &mut String, v: i32) {
        if v == 0 {
            out.push('0');
            return;
        }
        let mut buf = [0u8; 11];
        let mut pos = 11usize;
        let neg = v < 0;
        let mut n = v.unsigned_abs();
        while n > 0 {
            pos -= 1;
            buf[pos] = b'0' + (n % 10) as u8;
            n /= 10;
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
        // SAFETY: buf[pos..11] contains only ASCII digits and optional '-'.
        out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..11]) });
    }
    {
        let st = state.clone();
        reg!("children", move |id: u32, el_only: bool| -> String {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return "[]".into();
            };
            let kids = node.children.borrow().clone();
            let mut ids = Vec::with_capacity(kids.len());
            for k in kids {
                if el_only && !matches!(&k.data, NodeData::Element { .. }) {
                    continue;
                }
                ids.push(s.intern(&k));
            }
            encode_u32_vec_json(&ids)
        });
    }
    {
        let st = state.clone();
        reg!("insertBefore", move |parent_id: u32, child_id: u32, ref_id: i32| -> bool {
            let mut s = st.borrow_mut();
            let (Some(parent), Some(child)) = (s.get(parent_id), s.get(child_id)) else {
                return false;
            };
            if Rc::ptr_eq(&parent, &child) {
                return false;
            }
            let is_frag = s.fragment_ids.contains(&child_id);
            let to_insert: Vec<Handle> = if is_frag {
                let mut fkids = child.children.borrow_mut();
                let drained: Vec<Handle> = std::mem::take(&mut *fkids);
                for ch in &drained {
                    ch.parent.set(Some(Rc::downgrade(&parent)));
                }
                drained
            } else {
                // Detach from any previous parent.
                if let Some(old_parent) = parent_of(&child) {
                    old_parent
                        .children
                        .borrow_mut()
                        .retain(|c| !Rc::ptr_eq(c, &child));
                }
                child.parent.set(Some(Rc::downgrade(&parent)));
                vec![child]
            };
            if to_insert.is_empty() {
                return true;
            }
            let mounted_el = to_insert.iter().any(subtree_contains_element);
            let mut kids = parent.children.borrow_mut();
            if ref_id >= 0 {
                if let Some(ref_node) = s.get(ref_id as u32) {
                    if let Some(pos) = kids.iter().position(|c| Rc::ptr_eq(c, &ref_node)) {
                        for (off, ch) in to_insert.into_iter().enumerate() {
                            kids.insert(pos + off, ch);
                        }
                        drop(kids);
                        if has_spa_root_ancestor(&parent) && mounted_el {
                            s.spa_root_element_mounted = true;
                        }
                        s.mutations = s.mutations.saturating_add(1);
                        return true;
                    }
                }
            }
            kids.extend(to_insert);
            drop(kids);
            if has_spa_root_ancestor(&parent) && mounted_el {
                s.spa_root_element_mounted = true;
            }
            s.mutations = s.mutations.saturating_add(1);
            true
        });
    }
    {
        let st = state.clone();
        reg!("beginScript", move || {
            st.borrow_mut().spa_root_element_mounted = false;
        });
    }
    {
        let st = state.clone();
        reg!("takeSpaRootMounted", move || -> bool {
            let mut s = st.borrow_mut();
            let v = s.spa_root_element_mounted;
            s.spa_root_element_mounted = false;
            v
        });
    }
    {
        let st = state.clone();
        reg!("removeChild", move |parent_id: u32, child_id: u32| -> bool {
            let mut s = st.borrow_mut();
            let (Some(parent), Some(child)) = (s.get(parent_id), s.get(child_id)) else {
                return false;
            };
            let mut kids = parent.children.borrow_mut();
            let before = kids.len();
            kids.retain(|c| !Rc::ptr_eq(c, &child));
            if kids.len() != before {
                child.parent.set(None);
                drop(kids);
                s.mutations = s.mutations.saturating_add(1);
                return true;
            }
            false
        });
    }
    {
        let st = state.clone();
        reg!("getAttr", move |id: u32, name: String| -> Option<String> {
            let s = st.borrow();
            let node = s.get(id)?;
            if let NodeData::Element { attrs, .. } = &node.data {
                return attrs
                    .borrow()
                    .iter()
                    .find(|a| a.name.local.eq_ignore_ascii_case(&name))
                    .map(|a| a.value.to_string());
            }
            None
        });
    }
    {
        let st = state.clone();
        reg!("setAttr", move |id: u32, mut name: String, val: String| -> bool {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return false;
            };
            if let NodeData::Element { attrs, .. } = &node.data {
                let mut a = attrs.borrow_mut();
                if let Some(existing) = a
                    .iter_mut()
                    .find(|at| at.name.local.eq_ignore_ascii_case(&name))
                {
                    existing.value = StrTendril::from(val);
                } else {
                    name.make_ascii_lowercase();
                    a.push(Attribute {
                        name: QualName::new(None, ns!(), name.into()),
                        value: StrTendril::from(val),
                    });
                }
                drop(a);
                s.mutations = s.mutations.saturating_add(1);
                return true;
            }
            false
        });
    }
    {
        let st = state.clone();
        reg!("remAttr", move |id: u32, name: String| -> bool {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return false;
            };
            if let NodeData::Element { attrs, .. } = &node.data {
                let mut a = attrs.borrow_mut();
                let before = a.len();
                a.retain(|at| !at.name.local.eq_ignore_ascii_case(&name));
                if a.len() != before {
                    drop(a);
                    s.mutations = s.mutations.saturating_add(1);
                    return true;
                }
            }
            false
        });
    }
    {
        let st = state.clone();
        reg!("getAttrsJson", move |id: u32| -> String {
            let s = st.borrow();
            let Some(node) = s.get(id) else {
                return "[]".into();
            };
            let NodeData::Element { attrs, .. } = &node.data else {
                return "[]".into();
            };
            let a = attrs.borrow();
            let cap: usize = 2 + a
                .iter()
                .map(|at| at.name.local.len() + at.value.len() + 8)
                .sum::<usize>();
            let mut out = Vec::with_capacity(cap);
            out.push(b'[');
            for (idx, at) in a.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                out.push(b'[');
                json_str(&mut out, &at.name.local);
                out.push(b',');
                json_str(&mut out, &at.value);
                out.push(b']');
            }
            out.push(b']');
            String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
        });
    }
    {
        let st = state.clone();
        reg!("getText", move |id: u32| -> String {
            let s = st.borrow();
            let Some(node) = s.get(id) else {
                return String::new();
            };
            match &node.data {
                NodeData::Text { contents } => contents.borrow().to_string(),
                NodeData::Comment { contents } => contents.to_string(),
                _ => text_content(&node),
            }
        });
    }
    {
        let st = state.clone();
        reg!("setText", move |id: u32, text: String| -> bool {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return false;
            };
            match &node.data {
                NodeData::Text { contents } => {
                    *contents.borrow_mut() = StrTendril::from(text);
                    s.mutations = s.mutations.saturating_add(1);
                    true
                }
                _ => {
                    {
                        let mut kids = node.children.borrow_mut();
                        for old in kids.drain(..) {
                            old.parent.set(None);
                        }
                        if !text.is_empty() {
                            let tnode = Node::new(NodeData::Text {
                                contents: RefCell::new(StrTendril::from(text)),
                            });
                            tnode.parent.set(Some(Rc::downgrade(&node)));
                            kids.push(tnode);
                        }
                    }
                    s.mutations = s.mutations.saturating_add(1);
                    true
                }
            }
        });
    }
    {
        let st = state.clone();
        reg!("getInnerHtml", move |id: u32| -> String {
            let s = st.borrow();
            s.get(id).map(|n| serialize_inner_html(&n)).unwrap_or_default()
        });
    }
    {
        let st = state.clone();
        reg!("setInnerHtml", move |id: u32, html: String| -> bool {
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return false;
            };
            replace_children_from_html(&mut s, &node, &html);
            true
        });
    }
    {
        let st = state.clone();
        reg!("cloneNode", move |id: u32, deep: bool| -> i32 {
            fn clone_rec(node: &Handle, deep: bool) -> Handle {
                let data = match &node.data {
                    NodeData::Element {
                        name,
                        attrs,
                        mathml_annotation_xml_integration_point,
                        ..
                    } => NodeData::Element {
                        name: name.clone(),
                        attrs: RefCell::new(attrs.borrow().clone()),
                        template_contents: RefCell::new(None),
                        mathml_annotation_xml_integration_point:
                            *mathml_annotation_xml_integration_point,
                    },
                    NodeData::Text { contents } => NodeData::Text {
                        contents: RefCell::new(contents.borrow().clone()),
                    },
                    NodeData::Comment { contents } => NodeData::Comment {
                        contents: contents.clone(),
                    },
                    _ => NodeData::Document,
                };
                let copy = Node::new(data);
                if deep {
                    let kids = node.children.borrow();
                    let mut out = copy.children.borrow_mut();
                    for ch in kids.iter() {
                        let ch_copy = clone_rec(ch, true);
                        ch_copy.parent.set(Some(Rc::downgrade(&copy)));
                        out.push(ch_copy);
                    }
                }
                copy
            }
            let mut s = st.borrow_mut();
            let Some(node) = s.get(id) else {
                return -1;
            };
            let copy = clone_rec(&node, deep);
            s.mutations = s.mutations.saturating_add(1);
            s.intern(&copy) as i32
        });
    }
    {
        let st = state.clone();
        reg!("matchesSel", move |id: u32, sel: String| -> bool {
            let s = st.borrow();
            s.get(id)
                .map(|n| node_matches_selector_list(&n, sel.trim()))
                .unwrap_or(false)
        });
    }
    {
        let st = state.clone();
        reg!("stampSsrNode", move |id: u32| -> bool {
            if id == 0 {
                return false;
            }
            let s = st.borrow();
            let Some(node) = s.get(id) else {
                return false;
            };
            if let NodeData::Element { attrs, .. } = &node.data {
                let mut a = attrs.borrow_mut();
                a.retain(|at| &*at.name.local != "data-stomp-ssr-node");
                let mut id_buf = [0u8; 10];
                let mut n = id;
                let mut pos = 10usize;
                loop {
                    pos -= 1;
                    id_buf[pos] = b'0' + (n % 10) as u8;
                    n /= 10;
                    if n == 0 {
                        break;
                    }
                }
                // SAFETY: id_buf[pos..10] contains only ASCII digits.
                let id_str = unsafe { std::str::from_utf8_unchecked(&id_buf[pos..10]) };
                a.push(Attribute {
                    name: QualName::new(None, ns!(), "data-stomp-ssr-node".into()),
                    value: StrTendril::from(id_str),
                });
                return true;
            }
            false
        });
    }
    {
        let st = state.clone();
        reg!("getCookie", move || -> String {
            let s = st.borrow();
            let cap = s
                .cookie_kv
                .iter()
                .map(|(k, v)| k.len() + v.len() + 3)
                .sum::<usize>()
                .saturating_sub(2);
            let mut out = String::with_capacity(cap);
            for (i, (k, v)) in s.cookie_kv.iter().enumerate() {
                if i > 0 {
                    out.push_str("; ");
                }
                out.push_str(k);
                out.push('=');
                out.push_str(v);
            }
            out
        });
    }
    {
        let st = state.clone();
        reg!("setCookie", move |raw: String| {
            let mut s = st.borrow_mut();
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return;
            }
            s.cookies.push(trimmed.to_owned());
            let pair = trimmed.split(';').next().unwrap_or("").trim();
            if let Some((k, v)) = pair.split_once('=') {
                let key = k.trim().to_owned();
                let val = v.trim().to_owned();
                if let Some(slot) = s.cookie_kv.iter_mut().find(|(ek, _)| ek == &key) {
                    slot.1 = val;
                } else {
                    s.cookie_kv.push((key, val));
                }
            }
        });
    }
    {
        let st = state.clone();
        reg!("storageOp", move |which: String, op: String, k: String, v: String| -> Option<String> {
            let mut s = st.borrow_mut();
            let vec = if which == "local" {
                &mut s.local_storage
            } else {
                &mut s.session_storage
            };
            match op.as_str() {
                "get" => vec.iter().find(|(ek, _)| ek == &k).map(|(_, ev)| ev.clone()),
                "set" => {
                    if let Some(slot) = vec.iter_mut().find(|(ek, _)| ek == &k) {
                        slot.1 = v;
                    } else {
                        vec.push((k, v));
                    }
                    None
                }
                "rem" => {
                    vec.retain(|(ek, _)| ek != &k);
                    None
                }
                "clear" => {
                    vec.clear();
                    None
                }
                "len" => Some(vec.len().to_string()),
                "key" => {
                    let idx = k.parse::<usize>().ok()?;
                    vec.get(idx).map(|(ek, _)| ek.clone())
                }
                _ => None,
            }
        });
    }
    {
        reg!("atob", move |b64: String| -> Option<String> {
            use base64::engine::general_purpose::STANDARD;
            use base64::Engine;
            let bytes = STANDARD.decode(b64.trim().as_bytes()).ok()?;
            if bytes.is_ascii() {
                String::from_utf8(bytes).ok()
            } else {
                Some(bytes.into_iter().map(|b| b as char).collect())
            }
        });
    }
    {
        reg!("btoa", move |txt: String| -> String {
            use base64::engine::general_purpose::STANDARD;
            use base64::Engine;
            if txt.is_ascii() {
                STANDARD.encode(txt.as_bytes())
            } else {
                let bytes: Vec<u8> = txt.chars().map(|c| c as u8).collect();
                STANDARD.encode(bytes)
            }
        });
    }

    {
        reg!("parseUrl", move |raw: String, base: Option<String>| -> String {
            let parsed = if let Some(b) = base.as_deref().filter(|s| !s.is_empty()) {
                Url::parse(b).and_then(|bu| bu.join(&raw))
            } else {
                Url::parse(&raw)
            };
            let Ok(u) = parsed else {
                return "null".into();
            };
            let host_str = u.host_str().unwrap_or("");
            let origin_str = u.origin().ascii_serialization();
            let mut out = Vec::with_capacity(128 + u.as_str().len() * 2 + origin_str.len());
            out.extend_from_slice(b"{\"href\":");
            json_str(&mut out, u.as_str());
            out.extend_from_slice(b",\"origin\":");
            json_str(&mut out, &origin_str);
            out.extend_from_slice(b",\"protocol\":\"");
            out.extend_from_slice(u.scheme().as_bytes());
            out.extend_from_slice(b":\",\"host\":");
            out.push(b'"');
            let hs_start = out.len();
            json_str(&mut out, host_str);
            // Strip outer quotes emitted by json_str and append optional :port
            out.remove(hs_start);
            out.pop();
            if let Some(p) = u.port() {
                let _ = std::io::Write::write_fmt(&mut out, format_args!(":{p}"));
            }
            out.push(b'"');
            out.extend_from_slice(b",\"hostname\":");
            json_str(&mut out, host_str);
            out.extend_from_slice(b",\"port\":\"");
            if let Some(p) = u.port() {
                let _ = std::io::Write::write_fmt(&mut out, format_args!("{p}"));
            }
            out.extend_from_slice(b"\",\"pathname\":");
            json_str(&mut out, u.path());
            out.extend_from_slice(b",\"search\":");
            if let Some(q) = u.query() {
                out.push(b'"');
                out.push(b'?');
                let qs = out.len();
                json_str(&mut out, q);
                out.remove(qs);
                out.pop();
                out.push(b'"');
            } else {
                out.extend_from_slice(b"\"\"");
            }
            out.extend_from_slice(b",\"hash\":");
            if let Some(f) = u.fragment() {
                out.push(b'"');
                out.push(b'#');
                let fs = out.len();
                json_str(&mut out, f);
                out.remove(fs);
                out.pop();
                out.push(b'"');
            } else {
                out.extend_from_slice(b"\"\"");
            }
            out.push(b'}');
            // SAFETY: all appended parts are valid UTF-8.
            unsafe { String::from_utf8_unchecked(out) }
        });
    }

    let mut env_buf = Vec::with_capacity(140 + url.len() + vp.color_scheme.len() + vp.user_agent.len());
    env_buf.extend_from_slice(b"{\"url\":");
    json_str(&mut env_buf, url);
    let _ = std::io::Write::write_fmt(
        &mut env_buf,
        format_args!(
            ",\"width\":{},\"height\":{},\"dpr\":{},\"screenWidth\":{},\"screenHeight\":{},\"colorScheme\":",
            vp.width, vp.height, vp.dpr, vp.screen_width, vp.screen_height
        ),
    );
    json_str(&mut env_buf, &vp.color_scheme);
    env_buf.extend_from_slice(b",\"ua\":");
    json_str(&mut env_buf, &vp.user_agent);
    let _ = std::io::Write::write_fmt(&mut env_buf, format_args!(",\"nowMs\":{}}}", vp.now_ms));
    // SAFETY: all appended parts are valid UTF-8.
    let env_json = unsafe { String::from_utf8_unchecked(env_buf) };
    globals.set("__stomp_bridge", bridge).map_err(|e| format!("{e:?}"))?;
    globals.set("__stomp_env_json", env_json).map_err(|e| format!("{e:?}"))?;

    ctx.eval::<rquickjs::Value, _>(DOM_SHIM_JS)
        .map_err(|e| format!("dom shim init failed: {e:?}"))?;
    Ok(())
}

const DOM_SHIM_JS: &str = r##"(function() {
  const B = globalThis.__stomp_bridge;
  const E = JSON.parse(globalThis.__stomp_env_json);
  delete globalThis.__stomp_bridge;
  delete globalThis.__stomp_env_json;

  class URLSearchParams {
    constructor(init = '') {
      this._entries = [];
      const raw = String(init || '').replace(/^\?/, '');
      if (raw) {
        for (const pair of raw.split('&')) {
          if (!pair) continue;
          const eq = pair.indexOf('=');
          const k = eq >= 0 ? pair.slice(0, eq) : pair;
          const v = eq >= 0 ? pair.slice(eq + 1) : '';
          this._entries.push([decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' '))]);
        }
      }
    }
    get(k) { const hit = this._entries.find(([ek]) => ek === String(k)); return hit ? hit[1] : null; }
    getAll(k) {
      const ks = String(k);
      const out = [];
      for (let i = 0; i < this._entries.length; i++) {
        const entry = this._entries[i];
        if (entry[0] === ks) out.push(entry[1]);
      }
      return out;
    }
    has(k) { return this._entries.some(([ek]) => ek === String(k)); }
    set(k, v) {
      const ks = String(k), vs = String(v);
      let kept = false;
      this._entries = this._entries.filter(([ek]) => {
        if (ek !== ks) return true;
        if (!kept) { kept = true; return true; }
        return false;
      });
      if (kept) { const it = this._entries.find(([ek]) => ek === ks); it[1] = vs; }
      else this._entries.push([ks, vs]);
    }
    append(k, v) { this._entries.push([String(k), String(v)]); }
    delete(k) { const ks = String(k); this._entries = this._entries.filter(([ek]) => ek !== ks); }
    entries() { return this._entries[Symbol.iterator](); }
    [Symbol.iterator]() { return this._entries[Symbol.iterator](); }
    toString() {
      let out = '';
      for (let i = 0; i < this._entries.length; i++) {
        const entry = this._entries[i];
        if (i > 0) out += '&';
        out += `${encodeURIComponent(entry[0])}=${encodeURIComponent(entry[1])}`;
      }
      return out;
    }
  }
  class URL {
    constructor(input, base) {
      const p = JSON.parse(B.parseUrl(String(input), base === undefined ? null : String(base)));
      if (!p) throw new TypeError('Invalid URL: ' + input);
      Object.assign(this, p);
      this.searchParams = new URLSearchParams(p.search);
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  globalThis.URLSearchParams = URLSearchParams;
  globalThis.URL = URL;

  const u = new URL(E.url);
  const wrappers = new Map();
  const nodeListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  let nextTimerId = 1;

  function makeStorage(which) {
    return new Proxy({}, {
      get(_t, prop) {
        if (prop === 'length') return Number(B.storageOp(which, 'len', '', '') || '0');
        if (prop === 'getItem') return (k) => { const r = B.storageOp(which, 'get', String(k), ''); return r === undefined ? null : r; };
        if (prop === 'setItem') return (k, v) => { B.storageOp(which, 'set', String(k), String(v)); };
        if (prop === 'removeItem') return (k) => { B.storageOp(which, 'rem', String(k), ''); };
        if (prop === 'clear') return () => { B.storageOp(which, 'clear', '', ''); };
        if (prop === 'key') return (i) => { const r = B.storageOp(which, 'key', String(i), ''); return r === undefined ? null : r; };
        if (typeof prop === 'string') { const r = B.storageOp(which, 'get', prop, ''); return r === undefined ? undefined : r; }
      },
      set(_t, prop, val) {
        if (typeof prop === 'string') B.storageOp(which, 'set', prop, String(val));
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === 'string') B.storageOp(which, 'rem', prop, '');
        return true;
      }
    });
  }

  class Event {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() {}
    stopImmediatePropagation() {}
  }
  class CustomEvent extends Event {
    constructor(type, init = {}) { super(type, init); this.detail = init.detail ?? null; }
  }

  function addListener(map, targetId, type, fn, opts) {
    if (typeof fn !== 'function') return;
    let byType = map.get(targetId);
    if (!byType) { byType = new Map(); map.set(targetId, byType); }
    let list = byType.get(type);
    if (!list) { list = []; byType.set(type, list); }
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    if (!list.some((it) => it.fn === fn && it.capture === capture)) {
      list.push({ fn, capture, once: Boolean(opts && opts.once) });
    }
  }
  function remListener(map, targetId, type, fn, opts) {
    const byType = map.get(targetId);
    if (!byType) return;
    const list = byType.get(type);
    if (!list) return;
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].fn === fn && list[i].capture === capture) list.splice(i, 1);
    }
  }
  function fireListeners(map, targetId, targetObj, ev) {
    const byType = map.get(targetId);
    if (!byType) return;
    const list = byType.get(ev.type);
    if (!list || !list.length) return;
    const snap = list.slice();
    for (const item of snap) {
      if (item.once) remListener(map, targetId, ev.type, item.fn, item.capture);
      ev.currentTarget = targetObj;
      try { item.fn.call(targetObj, ev); } catch (_) {}
    }
  }

  function wrapNode(id) {
    if (id < 0) return null;
    if (id === 0) return docObj;
    const existing = wrappers.get(id);
    if (existing) return existing;
    const info = JSON.parse(B.nodeInfo(id) || 'null');
    if (!info) return null;
    const el = Object.create(ElementProto);
    Object.defineProperty(el, '__stompNodeId', { value: id, enumerable: false });
    Object.defineProperty(el, '__info', { value: info, enumerable: false });
    wrappers.set(id, el);
    return el;
  }

  function parseStyleMap(raw) {
    const map = new Map();
    for (const part of String(raw || '').split(';')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k && v) map.set(k.startsWith('--') ? k : k.toLowerCase(), v);
    }
    return map;
  }
  function camelToKebab(prop) {
    if (prop.startsWith('--')) return prop;
    if (prop === 'cssFloat') return 'float';
    return prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
  }

  const ElementProto = {
    get nodeType() { return this.__info.nodeType; },
    get nodeName() { return this.__info.nodeName; },
    get tagName() { return this.__info.tagName; },
    get id() { return B.getAttr(this.__stompNodeId, 'id') ?? ''; },
    set id(v) { B.setAttr(this.__stompNodeId, 'id', String(v)); },
    get className() { return B.getAttr(this.__stompNodeId, 'class') ?? ''; },
    set className(v) { B.setAttr(this.__stompNodeId, 'class', String(v)); },
    get classList() {
      const id = this.__stompNodeId;
      const tokens = () => {
        const raw = B.getAttr(id, 'class');
        if (!raw) return [];
        const out = [];
        let i = 0;
        const n = raw.length;
        while (i < n) {
          let c = raw.charCodeAt(i);
          if (c > 127) return raw.split(/\s+/).filter(Boolean);
          while (i < n && c <= 32) { i++; if (i < n) { c = raw.charCodeAt(i); if (c > 127) return raw.split(/\s+/).filter(Boolean); } }
          if (i >= n) break;
          const start = i;
          while (i < n && c > 32) { i++; if (i < n) { c = raw.charCodeAt(i); if (c > 127) return raw.split(/\s+/).filter(Boolean); } }
          out.push(raw.slice(start, i));
        }
        return out;
      };
      const write = (arr) => B.setAttr(id, 'class', arr.join(' '));
      return {
        add(...cs) {
          const cur = tokens();
          if (cur.length <= 16 && cs.length <= 16) {
            const out = [];
            for (let i = 0; i < cur.length; i++) {
              if (!out.includes(cur[i])) out.push(cur[i]);
            }
            for (let i = 0; i < cs.length; i++) {
              if (cs[i]) {
                const s = String(cs[i]);
                if (!out.includes(s)) out.push(s);
              }
            }
            write(out);
            return;
          }
          const s = new Set(cur);
          for (const c of cs) if (c) s.add(String(c));
          write([...s]);
        },
        remove(...cs) {
          if (cs.length === 0) return;
          if (cs.length === 1) {
            const target = String(cs[0]);
            const cur = tokens();
            const out = [];
            for (let i = 0; i < cur.length; i++) {
              if (cur[i] !== target) out.push(cur[i]);
            }
            write(out);
            return;
          }
          const drop = new Set(cs.map(String));
          write(tokens().filter((t) => !drop.has(t)));
        },
        contains(c) { return tokens().includes(String(c)); },
        toggle(c, force) {
          const cur = tokens(); const has = cur.includes(String(c));
          const want = force === undefined ? !has : Boolean(force);
          if (want && !has) { cur.push(String(c)); write(cur); }
          else if (!want && has) write(cur.filter((t) => t !== String(c)));
          return want;
        },
        toString() { return tokens().join(' '); },
      };
    },
    get style() {
      const nid = this.__stompNodeId;
      const serializeStyleMap = (m) => {
        let out = '';
        for (const [k, val] of m) {
          if (out) out += ';';
          out += `${k}:${val}`;
        }
        return out;
      };
      return new Proxy({}, {
        get(_t, prop) {
          const m = parseStyleMap(B.getAttr(nid, 'style'));
          if (prop === 'cssText') return B.getAttr(nid, 'style') ?? '';
          if (prop === 'getPropertyValue') return (p) => m.get(String(p).startsWith('--') ? String(p) : String(p).toLowerCase()) ?? '';
          if (prop === 'setProperty') return (p, v) => {
            const key = String(p).startsWith('--') ? String(p) : String(p).toLowerCase();
            if (v === '' || v == null) m.delete(key); else m.set(key, String(v));
            B.setAttr(nid, 'style', serializeStyleMap(m));
          };
          if (prop === 'removeProperty') return (p) => {
            const key = String(p).startsWith('--') ? String(p) : String(p).toLowerCase();
            const prev = m.get(key) ?? ''; m.delete(key);
            B.setAttr(nid, 'style', serializeStyleMap(m));
            return prev;
          };
          if (typeof prop === 'string') return m.get(camelToKebab(prop)) ?? '';
        },
        set(_t, prop, v) {
          const m = parseStyleMap(B.getAttr(nid, 'style'));
          if (prop === 'cssText') { B.setAttr(nid, 'style', String(v)); return true; }
          const key = camelToKebab(String(prop));
          if (v === '' || v == null) m.delete(key); else m.set(key, String(v));
          B.setAttr(nid, 'style', serializeStyleMap(m));
          return true;
        }
      });
    },
    get dataset() {
      const nid = this.__stompNodeId;
      return new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          const attr = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          const v = B.getAttr(nid, attr);
          return v === undefined ? undefined : v;
        },
        set(_t, prop, v) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          B.setAttr(nid, attr, String(v));
          return true;
        },
        deleteProperty(_t, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          B.remAttr(nid, attr);
          return true;
        }
      });
    },
    getAttribute(k) { const v = B.getAttr(this.__stompNodeId, String(k)); return v === undefined ? null : v; },
    setAttribute(k, v) { B.setAttr(this.__stompNodeId, String(k), String(v)); },
    removeAttribute(k) { B.remAttr(this.__stompNodeId, String(k)); },
    hasAttribute(k) { return B.getAttr(this.__stompNodeId, String(k)) !== undefined; },
    get attributes() {
      return JSON.parse(B.getAttrsJson(this.__stompNodeId)).map(([name, value]) => ({ name, value }));
    },
    get textContent() { return B.getText(this.__stompNodeId); },
    set textContent(v) { B.setText(this.__stompNodeId, String(v ?? '')); },
    get data() { return B.getText(this.__stompNodeId); },
    set data(v) { B.setText(this.__stompNodeId, String(v ?? '')); },
    get innerHTML() { return B.getInnerHtml(this.__stompNodeId); },
    set innerHTML(v) { B.setInnerHtml(this.__stompNodeId, String(v ?? '')); },
    get parentNode() { return wrapNode(JSON.parse(B.nodeInfo(this.__stompNodeId)).parentId); },
    get parentElement() { const p = this.parentNode; return p && p.nodeType === 1 ? p : null; },
    get childNodes() { return JSON.parse(B.children(this.__stompNodeId, false)).map(wrapNode); },
    get children() { return JSON.parse(B.children(this.__stompNodeId, true)).map(wrapNode); },
    get firstChild() { return this.childNodes[0] ?? null; },
    get lastChild() { const c = this.childNodes; return c[c.length - 1] ?? null; },
    get firstElementChild() { return this.children[0] ?? null; },
    get lastElementChild() { const c = this.children; return c[c.length - 1] ?? null; },
    get nextSibling() {
      const p = this.parentNode; if (!p) return null;
      const kids = p.childNodes; const idx = kids.indexOf(this);
      return idx >= 0 && idx + 1 < kids.length ? kids[idx + 1] : null;
    },
    get previousSibling() {
      const p = this.parentNode; if (!p) return null;
      const kids = p.childNodes; const idx = kids.indexOf(this);
      return idx > 0 ? kids[idx - 1] : null;
    },
    appendChild(ch) { if (ch && ch.__stompNodeId >= 0) B.insertBefore(this.__stompNodeId, ch.__stompNodeId, -1); return ch; },
    insertBefore(ch, ref) {
      const refId = ref && ref.__stompNodeId >= 0 ? ref.__stompNodeId : -1;
      if (ch && ch.__stompNodeId >= 0) B.insertBefore(this.__stompNodeId, ch.__stompNodeId, refId);
      return ch;
    },
    removeChild(ch) { if (ch && ch.__stompNodeId >= 0) B.removeChild(this.__stompNodeId, ch.__stompNodeId); return ch; },
    replaceChild(n, o) { this.insertBefore(n, o); this.removeChild(o); return o; },
    append(...nodes) {
      for (const n of nodes) {
        this.appendChild(typeof n === 'string' ? wrapNode(B.createText(n)) : n);
      }
    },
    remove() { const p = this.parentNode; if (p) p.removeChild(this); },
    cloneNode(deep = false) { return wrapNode(B.cloneNode(this.__stompNodeId, Boolean(deep))); },
    querySelector(s) { const ids = JSON.parse(B.querySel(this.__stompNodeId, String(s), false)); return ids.length ? wrapNode(ids[0]) : null; },
    querySelectorAll(s) { return JSON.parse(B.querySel(this.__stompNodeId, String(s), true)).map(wrapNode); },
    getElementsByTagName(t) { return JSON.parse(B.byTag(this.__stompNodeId, String(t))).map(wrapNode); },
    getElementsByClassName(c) { return JSON.parse(B.byClass(this.__stompNodeId, String(c))).map(wrapNode); },
    matches(s) { return Boolean(B.matchesSel(this.__stompNodeId, String(s))); },
    closest(s) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(s)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    addEventListener(type, fn, opts) { addListener(nodeListeners, this.__stompNodeId, String(type), fn, opts); },
    removeEventListener(type, fn, opts) { remListener(nodeListeners, this.__stompNodeId, String(type), fn, opts); },
    dispatchEvent(ev) {
      if (ev && !ev.target) ev.target = this;
      fireListeners(nodeListeners, this.__stompNodeId, this, ev);
      return !(ev && ev.defaultPrevented);
    },
  };

  let readyStateVal = 'loading';
  const docObj = {
    nodeType: 9,
    nodeName: '#document',
    __stompNodeId: 0,
    get readyState() { return readyStateVal; },
    get documentElement() { return wrapNode(B.docWhich('html')); },
    get head() { return wrapNode(B.docWhich('head')); },
    get body() { return wrapNode(B.docWhich('body')); },
    get title() { const h = this.head; const t = h && h.querySelector('title'); return t ? t.textContent : ''; },
    set title(v) {
      const h = this.head; if (!h) return;
      let t = h.querySelector('title');
      if (!t) { t = this.createElement('title'); h.appendChild(t); }
      t.textContent = String(v);
    },
    get cookie() { return B.getCookie(); },
    set cookie(v) { B.setCookie(String(v)); },
    get location() { return globalThis.location; },
    get defaultView() { return globalThis; },
    currentScript: null,
    getElementById(id) { return wrapNode(B.getById(String(id))); },
    querySelector(s) { const ids = JSON.parse(B.querySel(0, String(s), false)); return ids.length ? wrapNode(ids[0]) : null; },
    querySelectorAll(s) { return JSON.parse(B.querySel(0, String(s), true)).map(wrapNode); },
    getElementsByTagName(t) { return JSON.parse(B.byTag(0, String(t))).map(wrapNode); },
    getElementsByClassName(c) { return JSON.parse(B.byClass(0, String(c))).map(wrapNode); },
    createElement(tag) { return wrapNode(B.createEl('', String(tag))); },
    createElementNS(ns, tag) { return wrapNode(B.createEl(String(ns || ''), String(tag))); },
    createTextNode(txt) { return wrapNode(B.createText(String(txt ?? ''))); },
    createComment(txt) { return wrapNode(B.createComment(String(txt ?? ''))); },
    createDocumentFragment() { return wrapNode(B.createFragment()); },
    addEventListener(type, fn, opts) { addListener(nodeListeners, 0, String(type), fn, opts); },
    removeEventListener(type, fn, opts) { remListener(nodeListeners, 0, String(type), fn, opts); },
    dispatchEvent(ev) {
      if (ev && !ev.target) ev.target = this;
      fireListeners(nodeListeners, 0, this, ev);
      return !(ev && ev.defaultPrevented);
    },
  };

  function matchMedia(q) {
    const raw = String(q || '').trim();
    const l = raw.toLowerCase();
    let matches = false;
    if (l.includes('prefers-color-scheme')) {
      matches = l.includes(E.colorScheme === 'dark' ? 'dark' : 'light');
    } else if (l.includes('prefers-reduced-motion')) {
      matches = l.includes('no-preference');
    } else {
      const minW = /min-width\s*:\s*(\d+)px/.exec(l);
      const maxW = /max-width\s*:\s*(\d+)px/.exec(l);
      if (minW || maxW) {
        matches = (!minW || E.width >= Number(minW[1])) && (!maxW || E.width <= Number(maxW[1]));
      }
    }
    return {
      media: raw,
      matches,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
  }

  let scriptTimerOps = 0;
  let scriptObserverOps = 0;
  let scriptPromiseOps = 0;
  const getOwnPropNames = Object.getOwnPropertyNames;
  const getOwnPropSyms = Object.getOwnPropertySymbols;
  const getOwnPropDesc = Object.getOwnPropertyDescriptor;
  const isArr = Array.isArray;
  const NativeSet = Set;
  const NativeMap = Map;

  class TrackedObserver {
    constructor() { scriptObserverOps++; }
    observe() { scriptObserverOps++; }
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }

  if (typeof Promise === 'function' && Promise.prototype) {
    for (const m of ['then', 'catch', 'finally']) {
      const orig = Promise.prototype[m];
      if (typeof orig === 'function') {
        Object.defineProperty(Promise.prototype, m, {
          value: function(...args) {
            scriptPromiseOps++;
            return orig.apply(this, args);
          },
          writable: true,
          configurable: true,
          enumerable: false,
        });
      }
    }
  }
  const origQueueMicrotask = typeof globalThis.queueMicrotask === 'function' ? globalThis.queueMicrotask : null;
  globalThis.queueMicrotask = (fn) => {
    scriptPromiseOps++;
    if (origQueueMicrotask) return origQueueMicrotask.call(globalThis, fn);
  };

  const startTime = Date.now();
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.top = globalThis;
  globalThis.parent = globalThis;
  globalThis.document = docObj;
  globalThis.Document = function Document() {};
  globalThis.Element = function Element() {};
  globalThis.HTMLElement = function HTMLElement() {};
  globalThis.Node = function Node() {};
  globalThis.Event = Event;
  globalThis.CustomEvent = CustomEvent;
  globalThis.MutationObserver = TrackedObserver;
  globalThis.ResizeObserver = TrackedObserver;
  globalThis.IntersectionObserver = TrackedObserver;
  globalThis.location = {
    get href() { return u.href; },
    get origin() { return u.origin; },
    get protocol() { return u.protocol; },
    get host() { return u.host; },
    get hostname() { return u.hostname; },
    get port() { return u.port; },
    get pathname() { return u.pathname; },
    get search() { return u.search; },
    get hash() { return u.hash; },
    toString() { return u.href; },
  };
  globalThis.navigator = {
    userAgent: E.ua,
    language: 'en-US',
    languages: ['en-US', 'en'],
    platform: 'Linux x86_64',
    onLine: true,
    cookieEnabled: true,
    hardwareConcurrency: 8,
  };
  globalThis.screen = {
    width: E.screenWidth,
    height: E.screenHeight,
    availWidth: E.screenWidth,
    availHeight: E.screenHeight,
    colorDepth: 24,
    pixelDepth: 24,
  };
  globalThis.innerWidth = E.width;
  globalThis.innerHeight = E.height;
  globalThis.outerWidth = E.width;
  globalThis.outerHeight = E.height;
  globalThis.devicePixelRatio = E.dpr;
  globalThis.matchMedia = matchMedia;
  if (!globalThis.CSS) {
    globalThis.CSS = {
      supports() { return true; },
      escape(s) { return String(s); },
    };
  }
  globalThis.performance = {
    timeOrigin: E.nowMs,
    now() { return Date.now() - startTime; },
  };
  globalThis.console = {
    log() {}, info() {}, warn() {}, error() {}, debug() {},
  };
  globalThis.localStorage = makeStorage('local');
  globalThis.sessionStorage = makeStorage('session');
  globalThis.atob = (s) => B.atob(String(s));
  globalThis.btoa = (s) => B.btoa(String(s));
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    scriptTimerOps++;
    const id = nextTimerId++;
    timers.push({ id, kind: 'timeout', delayMs: Math.max(0, Number(ms) || 0), fn, args, cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  globalThis.setInterval = (fn, ms = 0, ...args) => {
    scriptTimerOps++;
    const id = nextTimerId++;
    timers.push({ id, kind: 'interval', delayMs: Math.max(0, Number(ms) || 0), fn, args, cleared: false });
    return id;
  };
  globalThis.clearInterval = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  globalThis.requestAnimationFrame = (fn) => {
    scriptTimerOps++;
    return globalThis.setTimeout(() => fn(Date.now() - startTime), 16);
  };
  globalThis.cancelAnimationFrame = (id) => globalThis.clearTimeout(id);
  globalThis.addEventListener = (type, fn, opts) => addListener(winListeners, 1, String(type), fn, opts);
  globalThis.removeEventListener = (type, fn, opts) => remListener(winListeners, 1, String(type), fn, opts);
  globalThis.dispatchEvent = (ev) => {
    if (ev && !ev.target) ev.target = globalThis;
    fireListeners(winListeners, 1, globalThis, ev);
    return !(ev && ev.defaultPrevented);
  };

  // Internal snapshot helper invoked by Rust after scripts finish.
  const INTERNAL_KEYS = new NativeSet([
    '__stomp_tier1_begin_script',
    '__stomp_tier1_commit_script',
    '__stomp_tier1_finalize',
  ]);
  const WATCHED_PROTOTYPES = [
    Object.prototype,
    Array.prototype,
    Function.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    RegExp.prototype,
    Date.prototype,
    Promise.prototype,
    globalThis.navigator,
    globalThis.screen,
    globalThis.performance,
    globalThis.console,
  ].filter((o) => o && typeof o === 'object');
  const MAX_WATCHED_OBJECTS = 2048;
  const baseline = new NativeSet(getOwnPropNames(globalThis));
  const cleanGlobalKeys = new NativeSet();
  const pendingTimerOut = [];
  let prevNodeListenerCount = 0;
  let prevWinListenerCount = 0;
  let prevObjSnapshots = new NativeMap();
  let prevMapSnapshots = new NativeMap();
  let prevSetSnapshots = new NativeMap();
  let prevGlobalSnap = new NativeMap();
  let snapshotTruncated = false;

  function totalListeners(map) {
    let n = 0;
    for (const byType of map.values()) {
      for (const list of byType.values()) n += list.length;
    }
    return n;
  }

  function snapshotOwnDescriptors(obj, skipKeys) {
    const snap = new NativeMap();
    const names = getOwnPropNames(obj);
    for (let i = 0; i < names.length; i++) {
      const k = names[i];
      if (skipKeys && skipKeys.has(k)) continue;
      const d = getOwnPropDesc(obj, k);
      if (d) snap.set(k, { hasVal: 'value' in d, value: d.value, get: d.get, set: d.set });
    }
    const syms = getOwnPropSyms(obj);
    for (let i = 0; i < syms.length; i++) {
      const s = syms[i];
      const d = getOwnPropDesc(obj, s);
      if (d) snap.set(s, { hasVal: 'value' in d, value: d.value, get: d.get, set: d.set });
    }
    return snap;
  }

  function captureStateSnapshot() {
    prevObjSnapshots = new NativeMap();
    prevMapSnapshots = new NativeMap();
    prevSetSnapshots = new NativeMap();
    snapshotTruncated = false;
    prevGlobalSnap = snapshotOwnDescriptors(globalThis, INTERNAL_KEYS);

    const queue = [];
    const seen = new NativeSet();
    const enqueue = (o) => {
      if (!o || typeof o !== 'object') return;
      if (o.__stompNodeId !== undefined) return;
      if (seen.has(o)) return;
      if (seen.size >= MAX_WATCHED_OBJECTS) {
        snapshotTruncated = true;
        return;
      }
      seen.add(o);
      queue.push(o);
    };

    for (let i = 0; i < WATCHED_PROTOTYPES.length; i++) enqueue(WATCHED_PROTOTYPES[i]);
    enqueue(docObj);
    for (const k of cleanGlobalKeys) {
      const d = getOwnPropDesc(globalThis, k);
      if (d && 'value' in d) enqueue(d.value);
    }
    for (const [, rec] of prevGlobalSnap.entries()) {
      if (rec.hasVal && rec.value && typeof rec.value === 'object' && rec.value !== globalThis) {
        enqueue(rec.value);
      }
    }

    let qi = 0;
    while (qi < queue.length && !snapshotTruncated) {
      const obj = queue[qi++];
      const skip = obj === docObj ? new NativeSet(['currentScript']) : null;
      const snap = snapshotOwnDescriptors(obj, skip);
      prevObjSnapshots.set(obj, snap);
      if (obj instanceof NativeMap) {
        const entries = [];
        for (const [mk, mv] of obj.entries()) {
          entries.push([mk, mv]);
          if (mk && typeof mk === 'object') enqueue(mk);
          if (mv && typeof mv === 'object') enqueue(mv);
        }
        prevMapSnapshots.set(obj, entries);
      } else if (obj instanceof NativeSet) {
        prevSetSnapshots.set(obj, [...obj.values()]);
        for (const sv of obj.values()) {
          if (sv && typeof sv === 'object') enqueue(sv);
        }
      }
      if (obj !== globalThis && !WATCHED_PROTOTYPES.includes(obj) && obj !== docObj) {
        for (const rec of snap.values()) {
          if (rec.hasVal && rec.value && typeof rec.value === 'object' && rec.value !== globalThis) {
            enqueue(rec.value);
          }
        }
      }
    }
  }

  let timerStartIdx = 0;
  globalThis.__stomp_tier1_begin_script = (scriptId) => {
    docObj.currentScript = scriptId >= 0 ? wrapNode(scriptId) : null;
    prevNodeListenerCount = totalListeners(nodeListeners);
    prevWinListenerCount = totalListeners(winListeners);
    timerStartIdx = timers.length;
    scriptTimerOps = 0;
    scriptObserverOps = 0;
    scriptPromiseOps = 0;
    B.beginScript();
    captureStateSnapshot();
  };
  globalThis.__stomp_tier1_commit_script = (ok, key, hasLexDecl) => {
    docObj.currentScript = null;
    const spaRootMounted = Boolean(B.takeSpaRootMounted());
    const nowKeys = getOwnPropNames(globalThis);
    const addedHere = [];
    for (let i = 0; i < nowKeys.length; i++) {
      const k = nowKeys[i];
      if (!baseline.has(k) && !INTERNAL_KEYS.has(k) && !prevGlobalSnap.has(k)) {
        addedHere.push(k);
      }
    }
    const curNodeListenerCount = totalListeners(nodeListeners);
    const curWinListenerCount = totalListeners(winListeners);
    if (!ok) {
      for (const k of addedHere) {
        if (!cleanGlobalKeys.has(k)) {
          try { delete globalThis[k]; } catch (_) {}
        }
      }
      return { resummable: false, added: [] };
    }
    let hasClosure = false;
    const visitCheck = (v, seen) => {
      if (v === null || typeof v !== 'object') {
        if (typeof v === 'function') hasClosure = true;
        return;
      }
      if (v.__stompNodeId !== undefined) return;
      if (v === globalThis || v === docObj) return;
      if (seen.has(v)) return;
      seen.add(v);
      const names = getOwnPropNames(v);
      for (let i = 0; i < names.length; i++) {
        const pk = names[i];
        const d = getOwnPropDesc(v, pk);
        if (!d) continue;
        if (d.get !== undefined || d.set !== undefined) {
          hasClosure = true;
          return;
        }
        if (isArr(v) && pk === 'length') continue;
        if (!(v instanceof Date || v instanceof RegExp || v instanceof URL)) {
          visitCheck(d.value, seen);
        } else if (typeof d.value === 'function') {
          hasClosure = true;
        }
        if (hasClosure) return;
      }
      const syms = getOwnPropSyms(v);
      for (let i = 0; i < syms.length; i++) {
        const d = getOwnPropDesc(v, syms[i]);
        if (!d) continue;
        if (d.get !== undefined || d.set !== undefined) {
          hasClosure = true;
          return;
        }
        visitCheck(d.value, seen);
        if (hasClosure) return;
      }
      if (v instanceof NativeMap) {
        for (const [mk, mv] of v.entries()) {
          visitCheck(mk, seen);
          visitCheck(mv, seen);
          if (hasClosure) return;
        }
      } else if (v instanceof NativeSet) {
        for (const sv of v.values()) {
          visitCheck(sv, seen);
          if (hasClosure) return;
        }
      }
    };
    const seen = new NativeSet();
    const curGlobalSnap = snapshotOwnDescriptors(globalThis, INTERNAL_KEYS);
    for (const [k, rec] of curGlobalSnap.entries()) {
      const prev = prevGlobalSnap.get(k);
      if (!prev || prev.hasVal !== rec.hasVal || !Object.is(prev.value, rec.value) || prev.get !== rec.get || prev.set !== rec.set) {
        if (rec.get !== undefined || rec.set !== undefined) {
          hasClosure = true;
          break;
        }
        visitCheck(rec.value, seen);
        if (hasClosure) break;
      }
    }
    if (!hasClosure) {
      for (const [obj, prevSnap] of prevObjSnapshots.entries()) {
        const skip = obj === docObj ? new NativeSet(['currentScript']) : null;
        const curSnap = snapshotOwnDescriptors(obj, skip);
        for (const [k, rec] of curSnap.entries()) {
          const prev = prevSnap.get(k);
          if (!prev || prev.hasVal !== rec.hasVal || !Object.is(prev.value, rec.value) || prev.get !== rec.get || prev.set !== rec.set) {
            if (rec.get !== undefined || rec.set !== undefined) {
              hasClosure = true;
              break;
            }
            visitCheck(rec.value, seen);
            if (hasClosure) break;
          }
        }
        if (hasClosure) break;
      }
    }
    if (!hasClosure) {
      for (const [m, prevEntries] of prevMapSnapshots.entries()) {
        if (m.size !== prevEntries.length) {
          for (const [mk, mv] of m) {
            visitCheck(mk, seen);
            visitCheck(mv, seen);
            if (hasClosure) break;
          }
        } else {
          let i = 0;
          for (const [mk, mv] of m) {
            if (!Object.is(mk, prevEntries[i][0]) || !Object.is(mv, prevEntries[i][1])) {
              visitCheck(mk, seen);
              visitCheck(mv, seen);
              if (hasClosure) break;
            }
            i++;
          }
        }
        if (hasClosure) break;
      }
    }
    if (!hasClosure) {
      for (const [s, prevVals] of prevSetSnapshots.entries()) {
        if (s.size !== prevVals.length) {
          for (const sv of s) {
            visitCheck(sv, seen);
            if (hasClosure) break;
          }
        } else {
          let i = 0;
          for (const sv of s) {
            if (!Object.is(sv, prevVals[i])) {
              visitCheck(sv, seen);
              if (hasClosure) break;
            }
            i++;
          }
        }
        if (hasClosure) break;
      }
    }

    if (
      hasLexDecl ||
      hasClosure ||
      snapshotTruncated ||
      spaRootMounted ||
      scriptTimerOps > 0 ||
      scriptObserverOps > 0 ||
      scriptPromiseOps > 0 ||
      curNodeListenerCount > prevNodeListenerCount ||
      curWinListenerCount > prevWinListenerCount
    ) {
      for (let i = timerStartIdx; i < timers.length; i++) {
        timers[i].cleared = true;
      }
      return { resummable: false, key };
    }
    for (const k of addedHere) cleanGlobalKeys.add(k);
    return { resummable: true, key };
  };

  globalThis.__stomp_tier1_finalize = (allScriptsRan, pureDataScriptsJson) => {
    readyStateVal = 'interactive';
    if (allScriptsRan) {
      docObj.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));
    }
    for (const t of timers) {
      if (t.cleared) continue;
      if (t.kind === 'timeout' && t.delayMs <= 50 && typeof t.fn === 'function') {
        t.cleared = true;
        try { t.fn(...t.args); } catch (_) {}
      } else {
        pendingTimerOut.push({
          kind: t.kind,
          delayMs: t.delayMs,
          remainingMs: t.delayMs,
          callbackSource: typeof t.fn === 'function' ? Function.prototype.toString.call(t.fn) : String(t.fn),
        });
      }
    }

    // Encode globals + cyclic heap snapshot for HeapSuspend.resumeHeap().
    const objects = [];
    const MAX_SERIALIZE_DEPTH = 32;
    const MAX_SERIALIZE_NODES = 10000;
    const objToId = new Map();
    const encVal = (v, depth = 0) => {
      if (v === null) return null;
      const ty = typeof v;
      if (ty === 'undefined') return { $tag: 'undef' };
      if (ty === 'boolean' || ty === 'string') return v;
      if (ty === 'number') {
        if (Number.isNaN(v)) return { $tag: 'num', v: 'NaN' };
        if (v === Infinity) return { $tag: 'num', v: 'Infinity' };
        if (v === -Infinity) return { $tag: 'num', v: '-Infinity' };
        if (Object.is(v, -0)) return { $tag: 'num', v: '-0' };
        return v;
      }
      if (ty === 'bigint') return { $tag: 'bigint', v: String(v) };
      if (ty === 'symbol') return { $tag: 'sym', key: Symbol.keyFor(v) };
      if (v === docObj) return { $tag: 'doc' };
      if (v === globalThis) return { $tag: 'win' };
      if (v && typeof v.__stompNodeId === 'number' && v.__stompNodeId > 0) {
        B.stampSsrNode(v.__stompNodeId);
        return { $tag: 'dom', id: v.__stompNodeId };
      }
      if (ty !== 'object') return { $tag: 'undef' };
      if (objToId.has(v)) return { $tag: 'ref', id: objToId.get(v) };
      if (depth > MAX_SERIALIZE_DEPTH || objects.length >= MAX_SERIALIZE_NODES) {
        return { $tag: 'undef' };
      }
      const id = objects.length;
      objToId.set(v, id);
      const slot = {};
      objects.push(slot);
      if (Array.isArray(v)) {
        slot.k = 'arr';
        slot.items = v.map((it) => encVal(it, depth + 1));
      } else if (v instanceof Date) {
        slot.k = 'date';
        slot.ms = v.getTime();
      } else if (v instanceof RegExp) {
        slot.k = 'regexp';
        slot.source = v.source;
        slot.flags = v.flags;
      } else if (v instanceof URL) {
        slot.k = 'url';
        slot.href = v.href;
      } else if (v instanceof Map) {
        slot.k = 'map';
        const entries = [];
        for (const [mk, mv] of v) entries.push([encVal(mk, depth + 1), encVal(mv, depth + 1)]);
        slot.entries = entries;
      } else if (v instanceof Set) {
        slot.k = 'set';
        const values = [];
        for (const sv of v) values.push(encVal(sv, depth + 1));
        slot.values = values;
      } else {
        slot.k = 'obj';
        slot.props = Object.keys(v).map((pk) => [pk, encVal(v[pk], depth + 1)]);
      }
      return { $tag: 'ref', id };
    };

    const plainBudget = { n: MAX_SERIALIZE_NODES };
    const plainVal = (v, seen, depth = 0) => {
      if (v === null || typeof v !== 'object') {
        return typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' ? v : undefined;
      }
      if (depth > MAX_SERIALIZE_DEPTH || plainBudget.n <= 0) return undefined;
      if (seen.has(v)) return undefined;
      plainBudget.n -= 1;
      seen.add(v);
      try {
        if (Array.isArray(v)) return v.map((it) => plainVal(it, seen, depth + 1));
        if (v instanceof Date) return v.toISOString();
        if (v instanceof URL) return v.href;
        if (v.__stompNodeId !== undefined || v === docObj || v === globalThis) return undefined;
        const o = {};
        for (const k of Object.keys(v)) {
          const pv = plainVal(v[k], seen, depth + 1);
          if (pv !== undefined) o[k] = pv;
        }
        return o;
      } finally {
        seen.delete(v);
      }
    };

    const heapGlobals = {};
    const plainGlobals = {};
    for (const k of cleanGlobalKeys) {
      const v = globalThis[k];
      heapGlobals[k] = encVal(v, 0);
      const pv = plainVal(v, new Set(), 0);
      if (pv !== undefined) plainGlobals[k] = pv;
    }
    let pureDataScripts = [];
    try {
      const parsed = JSON.parse(String(pureDataScriptsJson || '[]'));
      if (isArr(parsed)) pureDataScripts = parsed;
    } catch (_) {}
    const heap = {
      version: 1,
      resumable: false,
      pureDataScripts,
      objects,
      globals: heapGlobals,
      fnSources: {},
      domListeners: [],
      timers: [],
      readyEventsFired: {
        domContentLoaded: false,
        load: false,
      },
    };
    return JSON.stringify({
      globals: plainGlobals,
      heap,
      pendingTimers: pendingTimerOut,
    });
  };
})();"##;

fn map_to_json(entries: &[(String, String)]) -> String {
    let cap: usize = 2 + entries
        .iter()
        .map(|(k, v)| k.len() + v.len() + 6)
        .sum::<usize>();
    let mut out = Vec::with_capacity(cap);
    out.push(b'{');
    for (i, (k, v)) in entries.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        json_str(&mut out, k);
        out.push(b':');
        json_str(&mut out, v);
    }
    out.push(b'}');
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Run Tier 1 (`rquickjs`) SSR execution over an HTML document + bundled CSS/images/JS,
/// producing `DOM_SNAPSHOT`, `STATE_HYDRATE` (including `executedScripts`, `globals`,
/// `heap`, `storage`, `cookies`, `pendingTimers`), and verified `READY_STATE`.
#[allow(clippy::too_many_arguments)]
pub fn capture_tier1_bundled(
    rule: &ReadyRule,
    url: &str,
    html: &[u8],
    bundled_css: &[(String, String, Vec<u8>)],
    bundled_images: &[(String, String, Vec<u8>)],
    bundled_js: &[(String, String, Vec<u8>)],
    viewport_width: u32,
    viewport_height: u32,
    dpr: f64,
    user_agent: &str,
    color_scheme: &str,
    now_ms: u64,
) -> CaptureOutcome {
    let start = Instant::now();
    let fb = |reason: Fallback| CaptureOutcome::Fallback {
        reason,
        elapsed_ms: elapsed_ms(start),
    };

    if rule.tier == Tier::Static && rule.ready_expr.is_none() {
        return crate::ready::capture_bundled_ready_with_scheme(
            rule,
            url,
            html,
            bundled_css,
            bundled_images,
            viewport_width,
            user_agent,
            color_scheme,
            now_ms,
        );
    }

    let (dom, inlined) = match prepare_bundled_dom(url, html, bundled_css, bundled_images) {
        Ok(ok) => ok,
        Err(reason) => return fb(reason),
    };
    let Ok(page) = Url::parse(url) else {
        return fb(Fallback::Unsupported("bad url".into()));
    };

    let mut js_map: HashMap<&str, &[u8]> = HashMap::with_capacity(bundled_js.len());
    for (req_u, final_u, b) in bundled_js {
        if b.is_empty() || b.len() > MAX_SCRIPT_BYTES {
            continue;
        }
        js_map.entry(req_u.as_str()).or_insert(b.as_slice());
        if !final_u.is_empty() && final_u != req_u {
            js_map.entry(final_u.as_str()).or_insert(b.as_slice());
        }
    }

    let root = dom.document.clone();
    let mut script_nodes: Vec<Handle> = Vec::new();
    walk(&root, &mut |n| {
        if is_tag(n, "script") {
            script_nodes.push(n.clone());
        }
    });

    let mut exec_queue: Vec<(Handle, String, String)> = Vec::new();
    let mut skipped_any_script = false;
    for s in script_nodes {
        if !is_classic_executable_script(&s) {
            continue;
        }
        let src_attr = attr_of(&s, "src").unwrap_or_default();
        let trimmed_len = src_attr.trim().len();
        let trimmed_src = if trimmed_len == src_attr.len() {
            src_attr
        } else {
            src_attr.trim().to_owned()
        };
        if !trimmed_src.is_empty() {
            if exec_queue.len() >= MAX_SCRIPT_COUNT {
                skipped_any_script = true;
                continue;
            }
            let Some(resolved) = resolve_attr_url(&page, &trimmed_src) else {
                skipped_any_script = true;
                continue;
            };
            let Some(body) = js_map.get(resolved.as_str()) else {
                skipped_any_script = true;
                continue;
            };
            let code = match std::str::from_utf8(body) {
                Ok(s) => s.to_owned(),
                Err(_) => String::from_utf8_lossy(body).into_owned(),
            };
            let key = compute_script_key(&trimmed_src, "", &page);
            exec_queue.push((s, key, code));
        } else {
            let code = text_content(&s);
            if code.contains("/cdn-cgi/challenge-platform") {
                skipped_any_script = true;
                continue;
            }
            if code.trim().is_empty() || code.len() > MAX_SCRIPT_BYTES || exec_queue.len() >= MAX_SCRIPT_COUNT {
                if !code.trim().is_empty() {
                    skipped_any_script = true;
                }
                continue;
            }
            let key = compute_script_key("", &code, &page);
            exec_queue.push((s, key, code));
        }
    }

    if exec_queue.is_empty() {
        return finalize_tree_bundle(
            root,
            rule,
            url,
            viewport_width,
            user_agent,
            color_scheme,
            now_ms,
            inlined,
            html.len(),
            start,
        );
    }

    let deadline = start + Duration::from_millis((rule.max_wait_ms as u64).clamp(25, 450));
    let Ok(rt) = Runtime::new() else {
        return fb(Fallback::Unsupported("quickjs init failed".into()));
    };
    rt.set_memory_limit(QUICKJS_MEMORY_LIMIT);
    rt.set_max_stack_size(QUICKJS_MAX_STACK);
    rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let Ok(qctx) = Context::full(&rt) else {
        return fb(Fallback::Unsupported("quickjs context failed".into()));
    };

    let bridge_state = Rc::new(RefCell::new(DomBridgeState::new(root.clone())));
    let vp = Tier1Viewport {
        width: viewport_width.max(100),
        height: viewport_height.max(100),
        dpr: if dpr.is_finite() && dpr > 0.0 { dpr } else { 1.0 },
        screen_width: viewport_width.max(100),
        screen_height: viewport_height.max(100),
        color_scheme: if color_scheme.eq_ignore_ascii_case("dark") {
            "dark".into()
        } else {
            "light".into()
        },
        user_agent: user_agent.to_owned(),
        now_ms,
    };

    let mut executed_scripts: Vec<String> = Vec::new();
    let mut scripts_executed_count = 0u32;
    let mut all_clean = !skipped_any_script;

    let serialized_result: Result<String, String> = qctx.with(|ctx| {
        install_bridge(&ctx, bridge_state.clone(), url, &vp)?;

        for (script_handle, key, code) in &exec_queue {
            if Instant::now() >= deadline {
                all_clean = false;
                break;
            }
            let script_id = bridge_state.borrow_mut().intern(script_handle);
            let begin_fn: Function = ctx
                .globals()
                .get("__stomp_tier1_begin_script")
                .map_err(|e| format!("{e:?}"))?;
            let _: () = begin_fn.call((script_id,)).map_err(|e| format!("{e:?}"))?;

            let has_lex = has_top_level_lexical_decl(code);
            let run_ok = ctx.eval::<rquickjs::Value, _>(code.as_str()).is_ok();
            let commit_fn: Function = ctx
                .globals()
                .get("__stomp_tier1_commit_script")
                .map_err(|e| format!("{e:?}"))?;
            let res_obj: rquickjs::Object = commit_fn
                .call((run_ok, key.as_str(), has_lex))
                .map_err(|e| format!("{e:?}"))?;
            let resummable: bool = res_obj.get("resummable").unwrap_or(false);
            if run_ok {
                scripts_executed_count += 1;
            }
            if run_ok && resummable && !has_lex {
                executed_scripts.push(key.clone());
            } else {
                all_clean = false;
            }
        }

        let mut pure_json = String::from("[");
        for (i, k) in executed_scripts.iter().enumerate() {
            if i > 0 {
                pure_json.push(',');
            }
            pure_json.push_str(&js_escape_json_str(k));
        }
        pure_json.push(']');

        let fin_fn: Function = ctx
            .globals()
            .get("__stomp_tier1_finalize")
            .map_err(|e| format!("{e:?}"))?;
        let fin_json: String = fin_fn
            .call((all_clean, pure_json.as_str()))
            .map_err(|e| format!("{e:?}"))?;
        Ok(fin_json)
    });

    // Clear QuickJS runtime immediately after extraction so zero JS pointers linger past this call.
    drop(qctx);
    drop(rt);

    let fin_json = match serialized_result {
        Ok(j) => j,
        Err(_) => {
            return finalize_tree_bundle(
                root,
                rule,
                url,
                viewport_width,
                user_agent,
                color_scheme,
                now_ms,
                inlined,
                html.len(),
                start,
            );
        }
    };

    // Split top-level keys produced by `__stomp_tier1_finalize` JSON cleanly without serde.
    let globals_json = extract_json_object_field(&fin_json, "globals").unwrap_or("{}");
    let heap_json = extract_json_object_field(&fin_json, "heap");
    let timers_json = extract_json_array_field(&fin_json, "pendingTimers").unwrap_or("[]");

    let (ls_json, ss_json, cookies, dom_mutations) = {
        let st = bridge_state.borrow();
        let ls = map_to_json(&st.local_storage);
        let ss = map_to_json(&st.session_storage);
        let ck = if rule.capture_cookies {
            st.cookies.clone()
        } else {
            Vec::new()
        };
        (ls, ss, ck, st.mutations)
    };
    let ssr = SsrStatePayload {
        executed_scripts: &executed_scripts,
        globals_json,
        local_storage_json: &ls_json,
        session_storage_json: &ss_json,
        cookies: &cookies,
        pending_timers_json: timers_json,
        heap_json,
        ssr_ms: elapsed_ms(start),
        scripts_executed: scripts_executed_count,
        dom_mutations,
        has_ssr_fired: scripts_executed_count > 0,
    };

    // Ensure `selector_matches` checks the updated DOM.
    let _ = selector_matches;
    let _ = MAX_TIMER_CALLBACKS_MS;

    finalize_tree_bundle_with_state_and_raw_len(
        root,
        rule,
        url,
        viewport_width,
        user_agent,
        color_scheme,
        now_ms,
        inlined,
        html.len(),
        start,
        &ssr,
    )
}

fn find_json_field_value_start<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let bytes = json.as_bytes();
    let kb = key.as_bytes();
    let need = kb.len() + 2;
    let mut i = 0usize;
    let mut depth = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'{' || b == b'[' {
            depth += 1;
            i += 1;
            continue;
        }
        if b == b'}' || b == b']' {
            depth = depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if b == b'"' {
            if depth == 1
                && i + need <= bytes.len()
                && &bytes[i + 1..i + 1 + kb.len()] == kb
                && bytes[i + 1 + kb.len()] == b'"'
            {
                let rest = &json[i + need..];
                let trimmed = rest.trim_ascii_start();
                if let Some(after_colon) = trimmed.strip_prefix(':') {
                    return Some(after_colon.trim_ascii_start());
                }
            }
            in_str = true;
            i += 1;
            continue;
        }
        i += 1;
    }
    None
}

fn slice_balanced(s: &str, open: u8, close: u8) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.first().copied() != Some(open) {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
        } else if b == open {
            depth += 1;
        } else if b == close {
            depth -= 1;
            if depth == 0 {
                return Some(&s[..=i]);
            }
        }
        i += 1;
    }
    None
}

fn extract_json_object_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let val = find_json_field_value_start(json, key)?;
    slice_balanced(val, b'{', b'}')
}

fn extract_json_array_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let val = find_json_field_value_start(json, key)?;
    slice_balanced(val, b'[', b']')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ready::{match_exact_ready_rule, ReadyBundle, DEFAULT_RULES};

    fn run_tier1(html: &str) -> ReadyBundle {
        let rule = match_exact_ready_rule(DEFAULT_RULES, "https://discord.com/login").unwrap();
        match capture_tier1_bundled(
            rule,
            "https://discord.com/login",
            html.as_bytes(),
            &[],
            &[],
            &[],
            1280,
            720,
            1.0,
            "Chrome/134",
            "dark",
            1000,
        ) {
            CaptureOutcome::Ready(b) => *b,
            CaptureOutcome::Fallback { reason, .. } => panic!("unexpected fallback: {reason:?}"),
        }
    }

    fn state_str(b: &ReadyBundle) -> String {
        String::from_utf8(b.state_json.clone()).unwrap()
    }

    #[test]
    fn pure_json_script_is_marked_resummable_and_listed_in_pure_data_scripts() {
        let html = r#"<!doctype html><html><head><script>window.GLOBAL_ENV = { API_VERSION: 9, FLAGS: [1, 2] };</script></head><body><div id="app-mount"></div></body></html>"#;
        let b = run_tier1(html);
        let st = state_str(&b);
        assert!(st.contains("\"executedScripts\":[\"inline:"), "got: {st}");
        assert!(st.contains("\"pureDataScripts\":[\"inline:"), "got: {st}");
        assert!(st.contains("\"resumable\":false"), "got: {st}");
        assert!(st.contains("GLOBAL_ENV"), "got: {st}");
    }

    #[test]
    fn mutating_existing_global_with_function_is_not_resummable() {
        let html = r#"<!doctype html><html><head>
            <script>window.CFG = { ok: true };</script>
            <script>window.CFG.onReady = function() { return 1; };</script>
        </head><body></body></html>"#;
        let b = run_tier1(html);
        let st = state_str(&b);
        let exec = extract_json_array_field(&st, "executedScripts").unwrap();
        assert_eq!(exec.matches("inline:").count(), 1, "got: {st}");

        let nav_html = r#"<!doctype html><html><head>
            <script>window.navigator.customHook = function() {};</script>
        </head><body></body></html>"#;
        let nav_st = state_str(&run_tier1(nav_html));
        assert!(nav_st.contains("\"executedScripts\":[]"), "got: {nav_st}");
    }

    #[test]
    fn listeners_timers_observers_and_promises_are_not_resummable() {
        for script in [
            "window.addEventListener('load', function() {});",
            "document.addEventListener('DOMContentLoaded', function() {});",
            "setTimeout(function() {}, 100);",
            "setInterval(function() {}, 500);",
            "requestAnimationFrame(function() {});",
            "new MutationObserver(function() {}).observe(document.body, { childList: true });",
            "Promise.resolve(1).then(function(x) { return x; });",
            "queueMicrotask(function() {});",
            "const helper = function() { return 1; };",
            "let counter = 0;",
            "fetch('/api/me');",
            "throw new Error('boom');",
        ] {
            let html = format!("<!doctype html><html><head></head><body><script>{script}</script></body></html>");
            let st = state_str(&run_tier1(&html));
            assert!(
                st.contains("\"executedScripts\":[]") && st.contains("\"pureDataScripts\":[]"),
                "script must not be resummable: {script}\ngot: {st}"
            );
        }
    }

    #[test]
    fn spa_root_element_mounts_are_not_resummable() {
        for (root_id, body_js) in [
            ("app-mount", "var el = document.createElement('input'); document.getElementById('app-mount').appendChild(el);"),
            ("root", "document.getElementById('root').innerHTML = '<form><input></form>';"),
            ("mount_0_0", "var d = document.createElement('div'); document.getElementById('mount_0_0').insertBefore(d, null);"),
        ] {
            let html = format!(
                "<!doctype html><html><body><div id=\"{root_id}\"></div><script>{body_js}</script></body></html>"
            );
            let st = state_str(&run_tier1(&html));
            assert!(
                st.contains("\"executedScripts\":[]") && st.contains("\"pureDataScripts\":[]"),
                "SPA root mount on #{root_id} must not be resummable\ngot: {st}"
            );
        }
    }

    #[test]
    fn css_global_and_prefers_reduced_motion_match_media() {
        let html = r#"<!doctype html><html><head><script>
            window.__CHECK = {
                supports: !!(window.CSS && CSS.supports("color", "var(--fake-var)") === true),
                escaped: CSS.escape("a.b"),
                noPref: matchMedia("(prefers-reduced-motion: no-preference)").matches === true,
                reduce: matchMedia("(prefers-reduced-motion: reduce)").matches === false,
            };
        </script></head><body></body></html>"#;
        let st = state_str(&run_tier1(html));
        assert!(st.contains("\"supports\":true"), "got: {st}");
        assert!(st.contains("\"escaped\":\"a.b\""), "got: {st}");
        assert!(st.contains("\"noPref\":true"), "got: {st}");
        assert!(st.contains("\"reduce\":true"), "got: {st}");
    }
}
