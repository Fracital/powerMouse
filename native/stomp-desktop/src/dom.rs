use std::collections::HashSet;

/// Arena index identifying a node in a `DomTree` (Blink/Servo arena node handle).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct NodeId(pub usize);

#[derive(Debug, Clone)]
pub struct ElementData {
    pub tag: String,
    pub attrs: Vec<(String, String)>,
    pub id: Option<String>,
    pub classes: Vec<String>,
    /// Optional Shadow CSS boundary scope (for per-viewport style isolation).
    pub shadow_scope: Option<String>,
}

impl ElementData {
    pub fn new(tag: &str, attrs: Vec<(String, String)>) -> Self {
        let mut id = None;
        let mut classes = Vec::new();
        let mut shadow_scope = None;

        for (k, v) in &attrs {
            match k.as_str() {
                "id" if !v.is_empty() => id = Some(v.clone()),
                "class" => {
                    for cls in v.split_whitespace() {
                        if !cls.is_empty() {
                            classes.push(cls.to_string());
                        }
                    }
                }
                "data-shadow-scope" if !v.is_empty() => shadow_scope = Some(v.clone()),
                _ => {}
            }
        }

        Self {
            tag: tag.to_ascii_lowercase(),
            attrs,
            id,
            classes,
            shadow_scope,
        }
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.attrs
            .iter()
            .find(|(k, _)| k == &lower)
            .map(|(_, v)| v.as_str())
    }

    pub fn has_attr(&self, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        self.attrs.iter().any(|(k, _)| k == &lower)
    }

    pub fn pm_action(&self) -> Option<&str> {
        self.attr("data-pm-action").filter(|s| !s.is_empty())
    }

    pub fn has_class(&self, class_name: &str) -> bool {
        self.classes.iter().any(|c| c == class_name)
    }

    pub fn remove_attr(&mut self, name: &str) {
        let lower = name.to_ascii_lowercase();
        if lower == "id" {
            self.id = None;
        } else if lower == "class" {
            self.classes.clear();
        }
        self.attrs.retain(|(k, _)| k != &lower);
    }

    pub fn set_attr(&mut self, name: &str, value: String) {
        let lower = name.to_ascii_lowercase();
        if lower == "id" {
            self.id = if value.is_empty() {
                None
            } else {
                Some(value.clone())
            };
        } else if lower == "class" {
            self.classes = value
                .split_whitespace()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect();
        }
        if let Some((_, existing)) = self.attrs.iter_mut().find(|(k, _)| k == &lower) {
            *existing = value;
        } else {
            self.attrs.push((lower, value));
        }
    }
}

#[derive(Debug, Clone)]
pub enum NodeData {
    Document,
    Element(ElementData),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct DomNode {
    pub id: NodeId,
    pub parent: Option<NodeId>,
    pub children: Vec<NodeId>,
    pub data: NodeData,
}

#[derive(Debug, Clone)]
pub struct DomTree {
    pub nodes: Vec<DomNode>,
}

impl Default for DomTree {
    fn default() -> Self {
        Self::new()
    }
}

impl DomTree {
    pub fn new() -> Self {
        let root = DomNode {
            id: NodeId(0),
            parent: None,
            children: Vec::new(),
            data: NodeData::Document,
        };
        Self { nodes: vec![root] }
    }

    pub fn document(&self) -> NodeId {
        NodeId(0)
    }

    pub fn get(&self, id: NodeId) -> &DomNode {
        &self.nodes[id.0]
    }

    pub fn get_mut(&mut self, id: NodeId) -> &mut DomNode {
        &mut self.nodes[id.0]
    }

    pub fn element(&self, id: NodeId) -> Option<&ElementData> {
        match &self.nodes[id.0].data {
            NodeData::Element(el) => Some(el),
            _ => None,
        }
    }

    pub fn create_element(&mut self, tag: &str, attrs: Vec<(String, String)>) -> NodeId {
        let id = NodeId(self.nodes.len());
        self.nodes.push(DomNode {
            id,
            parent: None,
            children: Vec::new(),
            data: NodeData::Element(ElementData::new(tag, attrs)),
        });
        id
    }

    pub fn create_text(&mut self, text: impl Into<String>) -> NodeId {
        let id = NodeId(self.nodes.len());
        self.nodes.push(DomNode {
            id,
            parent: None,
            children: Vec::new(),
            data: NodeData::Text(text.into()),
        });
        id
    }

    pub fn append_child(&mut self, parent: NodeId, child: NodeId) {
        self.nodes[child.0].parent = Some(parent);
        self.nodes[parent.0].children.push(child);
    }

    pub fn set_shadow_scope(&mut self, node: NodeId, scope: Option<String>) {
        if let NodeData::Element(ref mut el) = self.nodes[node.0].data {
            el.shadow_scope = scope;
        }
    }

    pub fn set_element_attr(&mut self, node: NodeId, name: &str, value: String) {
        if let NodeData::Element(ref mut el) = self.nodes[node.0].data {
            el.set_attr(name, value);
        }
    }

    pub fn find_ancestor_tag(&self, node: NodeId, tag: &str) -> Option<NodeId> {
        let target = tag.to_ascii_lowercase();
        let mut cur = Some(node);
        while let Some(id) = cur {
            if let NodeData::Element(ref el) = self.nodes[id.0].data {
                if el.tag == target {
                    return Some(id);
                }
            }
            cur = self.nodes[id.0].parent;
        }
        None
    }

    pub fn base_href(&self) -> Option<String> {
        let base_node = self.find_first_tag(self.document(), "base")?;
        self.element(base_node)?
            .attr("href")
            .filter(|h| !h.is_empty())
            .map(|h| h.to_string())
    }

    /// Walks up the ancestor chain to find the nearest active Shadow CSS scope.
    pub fn effective_shadow_scope(&self, node: NodeId) -> Option<&str> {
        let mut cur = Some(node);
        while let Some(id) = cur {
            if let NodeData::Element(ref el) = self.nodes[id.0].data {
                if let Some(ref scope) = el.shadow_scope {
                    return Some(scope.as_str());
                }
            }
            cur = self.nodes[id.0].parent;
        }
        None
    }

    pub fn text_content(&self, node: NodeId) -> String {
        let mut out = String::new();
        self.collect_text(node, &mut out);
        out
    }

    fn collect_text(&self, node: NodeId, out: &mut String) {
        match &self.nodes[node.0].data {
            NodeData::Text(t) => out.push_str(t),
            NodeData::Document | NodeData::Element(_) => {
                for &child in &self.nodes[node.0].children {
                    self.collect_text(child, out);
                }
            }
        }
    }

    pub fn title(&self) -> Option<String> {
        let title_node = self.find_first_tag(self.document(), "title")?;
        let text = self.text_content(title_node).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    /// Extracts all `<link rel="stylesheet" href="...">` hrefs in document order.
    pub fn extract_stylesheet_links(&self) -> Vec<String> {
        let mut out = Vec::new();
        self.collect_stylesheet_links(self.document(), &mut out);
        out
    }

    fn collect_stylesheet_links(&self, node: NodeId, out: &mut Vec<String>) {
        if let NodeData::Element(ref el) = self.nodes[node.0].data {
            if el.tag == "link" {
                let is_stylesheet = el
                    .attr("rel")
                    .map(|r| {
                        r.split_whitespace()
                            .any(|tok| tok.eq_ignore_ascii_case("stylesheet"))
                    })
                    .unwrap_or(false);
                if is_stylesheet {
                    if let Some(href) = el.attr("href") {
                        if !href.is_empty() {
                            out.push(href.to_string());
                        }
                    }
                }
            }
        }
        for &child in &self.nodes[node.0].children {
            self.collect_stylesheet_links(child, out);
        }
    }

    /// Extracts all `<style>` text blocks along with their optional `data-scope` attribute.
    pub fn extract_styles(&self) -> Vec<(Option<String>, String)> {
        let mut out = Vec::new();
        self.collect_styles(self.document(), &mut out);
        out
    }

    fn collect_styles(&self, node: NodeId, out: &mut Vec<(Option<String>, String)>) {
        if let NodeData::Element(ref el) = self.nodes[node.0].data {
            if el.tag == "style" {
                let scope = el
                    .attr("data-scope")
                    .or_else(|| el.attr("data-shadow-scope"))
                    .map(|s| s.to_string())
                    .or_else(|| self.effective_shadow_scope(node).map(|s| s.to_string()));
                out.push((scope, self.text_content(node)));
                return;
            }
        }
        for &child in &self.nodes[node.0].children {
            self.collect_styles(child, out);
        }
    }

    pub fn find_first_tag(&self, root: NodeId, tag: &str) -> Option<NodeId> {
        let target = tag.to_ascii_lowercase();
        if let NodeData::Element(ref el) = self.nodes[root.0].data {
            if el.tag == target {
                return Some(root);
            }
        }
        for &child in &self.nodes[root.0].children {
            if let Some(found) = self.find_first_tag(child, &target) {
                return Some(found);
            }
        }
        None
    }

    pub fn body(&self) -> Option<NodeId> {
        self.find_first_tag(self.document(), "body")
    }

    pub fn find_by_id(&self, id: &str) -> Option<NodeId> {
        for node in &self.nodes {
            if let NodeData::Element(ref el) = node.data {
                if el.id.as_deref() == Some(id) {
                    return Some(node.id);
                }
            }
        }
        None
    }

    pub fn query_selector(&self, selector_list: &str) -> Option<NodeId> {
        self.query_selector_all(selector_list).into_iter().next()
    }

    pub fn query_selector_all(&self, selector_list: &str) -> Vec<NodeId> {
        let selectors = crate::css::parse_selector_list(selector_list);
        if selectors.is_empty() {
            return Vec::new();
        }
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        self.query_walk(self.document(), &selectors, &mut results, &mut seen);
        results
    }

    fn query_walk(
        &self,
        node: NodeId,
        selectors: &[crate::css::Selector],
        results: &mut Vec<NodeId>,
        seen: &mut HashSet<NodeId>,
    ) {
        if matches!(self.nodes[node.0].data, NodeData::Element(_)) {
            if selectors
                .iter()
                .any(|sel| crate::css::matches_selector(self, node, sel))
                && seen.insert(node)
            {
                results.push(node);
            }
        }
        for &child in &self.nodes[node.0].children {
            self.query_walk(child, selectors, results, seen);
        }
    }
}

fn is_void_element(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn is_raw_text_element(tag: &str) -> bool {
    matches!(tag, "style" | "script")
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i..].find(';') {
                let entity = &input[i + 1..i + semi_rel];
                let replacement = match entity {
                    "amp" => Some("&"),
                    "lt" => Some("<"),
                    "gt" => Some(">"),
                    "quot" => Some("\""),
                    "apos" | "#39" => Some("'"),
                    "nbsp" => Some(" "),
                    "times" => Some("x"),
                    "rarr" => Some("->"),
                    "larr" => Some("<-"),
                    "copy" => Some("(c)"),
                    "bull" => Some("*"),
                    "hellip" => Some("..."),
                    "middot" => Some("."),
                    "lsquo" | "rsquo" => Some("'"),
                    "ldquo" | "rdquo" => Some("\""),
                    "ndash" | "mdash" => Some("-"),
                    "laquo" => Some("<<"),
                    "raquo" => Some(">>"),
                    _ => None,
                };
                if let Some(rep) = replacement {
                    out.push_str(rep);
                    i += semi_rel + 1;
                    continue;
                }
                if let Some(num) = entity.strip_prefix('#') {
                    let code = if let Some(hex) =
                        num.strip_prefix('x').or_else(|| num.strip_prefix('X'))
                    {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        num.parse::<u32>().ok()
                    };
                    if let Some(ch) = code.and_then(char::from_u32) {
                        out.push(ch);
                        i += semi_rel + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

struct HtmlParser<'a> {
    src: &'a str,
    pos: usize,
    tree: DomTree,
    open_stack: Vec<NodeId>,
}

impl<'a> HtmlParser<'a> {
    fn new(src: &'a str) -> Self {
        let tree = DomTree::new();
        let doc = tree.document();
        Self {
            src,
            pos: 0,
            tree,
            open_stack: vec![doc],
        }
    }

    fn current_parent(&self) -> NodeId {
        *self.open_stack.last().unwrap_or(&NodeId(0))
    }

    fn remaining(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn eof(&self) -> bool {
        self.pos >= self.src.len()
    }

    fn peek_char(&self) -> Option<char> {
        self.remaining().chars().next()
    }

    fn next_char(&mut self) -> Option<char> {
        let ch = self.peek_char()?;
        self.pos += ch.len_utf8();
        Some(ch)
    }

    fn skip_whitespace(&mut self) {
        while let Some(ch) = self.peek_char() {
            if ch.is_ascii_whitespace() {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn parse(mut self) -> DomTree {
        while !self.eof() {
            if self.remaining().starts_with("<!--") {
                self.consume_comment();
            } else if self.remaining().starts_with("<!") || self.remaining().starts_with("<?") {
                self.consume_declaration();
            } else if self.remaining().starts_with("</") {
                self.consume_end_tag();
            } else if self.remaining().starts_with('<') {
                if let Some(next) = self.remaining()[1..].chars().next() {
                    if next.is_ascii_alphabetic() {
                        self.consume_start_tag();
                        continue;
                    }
                }
                self.consume_text_byte();
            } else {
                self.consume_text();
            }
        }
        self.tree
    }

    fn consume_comment(&mut self) {
        self.pos += 4;
        if let Some(end) = self.remaining().find("-->") {
            self.pos += end + 3;
        } else {
            self.pos = self.src.len();
        }
    }

    fn consume_declaration(&mut self) {
        if let Some(end) = self.remaining().find('>') {
            self.pos += end + 1;
        } else {
            self.pos = self.src.len();
        }
    }

    fn consume_text_byte(&mut self) {
        let start = self.pos;
        self.pos += 1;
        let text = &self.src[start..self.pos];
        let id = self.tree.create_text(text);
        self.tree.append_child(self.current_parent(), id);
    }

    fn consume_text(&mut self) {
        let start = self.pos;
        while !self.eof() && !self.remaining().starts_with('<') {
            self.next_char();
        }
        let raw = &self.src[start..self.pos];
        if !raw.is_empty() {
            let decoded = decode_entities(raw);
            let id = self.tree.create_text(decoded);
            self.tree.append_child(self.current_parent(), id);
        }
    }

    fn parse_tag_name(&mut self) -> String {
        let start = self.pos;
        while let Some(ch) = self.peek_char() {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == ':' {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
        self.src[start..self.pos].to_ascii_lowercase()
    }

    fn parse_attr_name(&mut self) -> String {
        let start = self.pos;
        while let Some(ch) = self.peek_char() {
            if ch.is_ascii_whitespace() || ch == '=' || ch == '>' || ch == '/' {
                break;
            }
            self.pos += ch.len_utf8();
        }
        self.src[start..self.pos].to_ascii_lowercase()
    }

    fn parse_attr_value(&mut self) -> String {
        self.skip_whitespace();
        match self.peek_char() {
            Some(quote @ ('"' | '\'')) => {
                self.pos += 1;
                let start = self.pos;
                while let Some(ch) = self.peek_char() {
                    if ch == quote {
                        let val = &self.src[start..self.pos];
                        self.pos += 1;
                        return decode_entities(val);
                    }
                    self.pos += ch.len_utf8();
                }
                decode_entities(&self.src[start..self.pos])
            }
            Some(_) => {
                let start = self.pos;
                while let Some(ch) = self.peek_char() {
                    if ch.is_ascii_whitespace() || ch == '>' {
                        break;
                    }
                    self.pos += ch.len_utf8();
                }
                decode_entities(&self.src[start..self.pos])
            }
            None => String::new(),
        }
    }

    fn consume_start_tag(&mut self) {
        self.pos += 1; // '<'
        let tag = self.parse_tag_name();
        let mut attrs = Vec::new();
        let mut self_closing = false;

        loop {
            self.skip_whitespace();
            if self.eof() {
                break;
            }
            if self.remaining().starts_with("/>") {
                self_closing = true;
                self.pos += 2;
                break;
            }
            if self.remaining().starts_with('>') {
                self.pos += 1;
                break;
            }
            let name = self.parse_attr_name();
            if name.is_empty() {
                self.next_char();
                continue;
            }
            self.skip_whitespace();
            let value = if self.remaining().starts_with('=') {
                self.pos += 1;
                self.parse_attr_value()
            } else {
                String::new()
            };
            attrs.push((name, value));
        }

        if tag.is_empty() {
            return;
        }

        let el_id = self.tree.create_element(&tag, attrs);
        self.tree.append_child(self.current_parent(), el_id);

        if is_raw_text_element(&tag) && !self_closing {
            self.consume_raw_text(&tag, el_id);
        } else if !self_closing && !is_void_element(&tag) {
            self.open_stack.push(el_id);
        }
    }

    fn consume_raw_text(&mut self, tag: &str, el_id: NodeId) {
        let close_needle = format!("</{}", tag);
        let start = self.pos;
        let lower_rem = self.remaining().to_ascii_lowercase();
        if let Some(rel) = lower_rem.find(&close_needle) {
            let content = &self.src[start..start + rel];
            if !content.is_empty() {
                let text_id = self.tree.create_text(content);
                self.tree.append_child(el_id, text_id);
            }
            self.pos = start + rel + close_needle.len();
            if let Some(gt) = self.remaining().find('>') {
                self.pos += gt + 1;
            } else {
                self.pos = self.src.len();
            }
        } else {
            let content = &self.src[start..];
            if !content.is_empty() {
                let text_id = self.tree.create_text(content);
                self.tree.append_child(el_id, text_id);
            }
            self.pos = self.src.len();
        }
    }

    fn consume_end_tag(&mut self) {
        self.pos += 2; // "</"
        let tag = self.parse_tag_name();
        if let Some(gt) = self.remaining().find('>') {
            self.pos += gt + 1;
        } else {
            self.pos = self.src.len();
        }

        if tag.is_empty() {
            return;
        }

        // Unwind open stack to the matching ancestor if present (never pop Document root).
        if let Some(idx) = self
            .open_stack
            .iter()
            .enumerate()
            .skip(1)
            .rev()
            .find(|(_, &id)| {
                self.tree
                    .element(id)
                    .map(|el| el.tag == tag)
                    .unwrap_or(false)
            })
            .map(|(idx, _)| idx)
        {
            self.open_stack.truncate(idx);
        }
    }
}

pub fn parse_html(html: &str) -> DomTree {
    HtmlParser::new(html).parse()
}
