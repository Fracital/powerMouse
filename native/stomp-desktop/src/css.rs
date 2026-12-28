use std::collections::{HashMap, HashSet};

use crate::dom::{DomTree, ElementData, NodeData, NodeId};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Color {
    pub const TRANSPARENT: Color = Color { r: 0, g: 0, b: 0, a: 0 };
    pub const BLACK: Color = Color { r: 0, g: 0, b: 0, a: 255 };
    pub const WHITE: Color = Color { r: 255, g: 255, b: 255, a: 255 };

    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b, a: 255 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LinearGradient {
    pub angle_deg: f32,
    pub start: Color,
    pub end: Color,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoxShadow {
    pub offset_x: f32,
    pub offset_y: f32,
    pub blur: f32,
    pub spread: f32,
    pub color: Color,
    pub inset: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum GridTrack {
    Px(f32),
    Fr(f32),
    Auto,
}

/// CSS length supporting px, %, em, vw, vh/dvh, calc() linear combinations, and auto.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Length {
    Px(f32),
    Percent(f32),
    Em(f32),
    Vw(f32),
    Vh(f32),
    /// Linear combination: `pct% + vw*vw + vh*vh + px`.
    Calc {
        pct: f32,
        vw: f32,
        vh: f32,
        px: f32,
    },
    Auto,
}

impl Length {
    pub fn to_px(self, parent_px: f32, font_size: f32, vp_w: f32, vp_h: f32) -> Option<f32> {
        match self {
            Length::Px(v) => Some(v),
            Length::Percent(p) => Some(parent_px * (p / 100.0)),
            Length::Em(e) => Some(e * font_size),
            Length::Vw(v) => Some(vp_w * (v / 100.0)),
            Length::Vh(v) => Some(vp_h * (v / 100.0)),
            Length::Calc { pct, vw, vh, px } => {
                Some(parent_px * (pct / 100.0) + vp_w * (vw / 100.0) + vp_h * (vh / 100.0) + px)
            }
            Length::Auto => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EdgeLengths {
    pub top: Length,
    pub right: Length,
    pub bottom: Length,
    pub left: Length,
}

impl Default for EdgeLengths {
    fn default() -> Self {
        Self::zero()
    }
}

impl EdgeLengths {
    pub const fn zero() -> Self {
        Self {
            top: Length::Px(0.0),
            right: Length::Px(0.0),
            bottom: Length::Px(0.0),
            left: Length::Px(0.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct EdgeSizes {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

impl EdgeSizes {
    pub fn horizontal(&self) -> f32 {
        self.left + self.right
    }

    pub fn vertical(&self) -> f32 {
        self.top + self.bottom
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Display {
    Block,
    Inline,
    InlineBlock,
    Flex,
    Grid,
    Table,
    TableRowGroup,
    TableRow,
    TableCell,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Position {
    Static,
    Relative,
    Absolute,
    Fixed,
    Sticky,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BorderCollapse {
    Separate,
    Collapse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListStyleType {
    None,
    Disc,
    Circle,
    Square,
    Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObjectFit {
    Fill,
    Contain,
    Cover,
    None,
    ScaleDown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundSize {
    Auto,
    Cover,
    Contain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundRepeat {
    Repeat,
    NoRepeat,
    RepeatX,
    RepeatY,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WordBreak {
    Normal,
    BreakAll,
    KeepAll,
    BreakWord,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FontFamily {
    Sans,
    Monospace,
    Serif,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WhiteSpace {
    Normal,
    Nowrap,
    Pre,
    PreWrap,
}

#[derive(Debug, Clone, Default)]
pub struct InteractionState {
    pub hovered: HashSet<NodeId>,
    pub focused: Option<NodeId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Visible,
    Hidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoxSizing {
    ContentBox,
    BorderBox,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlexDirection {
    Row,
    Column,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JustifyContent {
    FlexStart,
    Center,
    FlexEnd,
    SpaceBetween,
    SpaceAround,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlignItems {
    Stretch,
    FlexStart,
    Center,
    FlexEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FontWeight {
    Normal,
    Bold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextAlign {
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone)]
pub struct ComputedStyle {
    pub display: Display,
    pub position: Position,
    pub visibility: Visibility,
    pub opacity: f32,
    pub transform_offscreen: bool,
    pub box_sizing: BoxSizing,
    pub float_right: bool,
    pub z_index: i32,
    pub top: Length,
    pub right: Length,
    pub bottom: Length,
    pub left: Length,
    pub width: Length,
    pub height: Length,
    pub min_width: Length,
    pub min_height: Length,
    pub max_width: Length,
    pub max_height: Length,
    pub margin: EdgeLengths,
    pub padding: EdgeSizes,
    pub border_width: EdgeSizes,
    pub border_color: Color,
    pub border_top_color: Option<Color>,
    pub border_right_color: Option<Color>,
    pub border_bottom_color: Option<Color>,
    pub border_left_color: Option<Color>,
    pub border_radius: f32,
    pub border_collapse: BorderCollapse,
    pub border_spacing: f32,
    pub box_shadow: Option<BoxShadow>,
    pub overflow_hidden: bool,
    pub background_color: Color,
    pub background_image: Option<String>,
    pub background_gradient: Option<LinearGradient>,
    pub background_size: BackgroundSize,
    pub background_repeat: BackgroundRepeat,
    pub object_fit: ObjectFit,
    pub mask_image: Option<String>,
    pub list_style_type: ListStyleType,
    pub color: Color,
    pub font_size: f32,
    pub font_weight: FontWeight,
    pub font_family: FontFamily,
    pub line_height: f32,
    pub letter_spacing: f32,
    pub text_align: TextAlign,
    pub text_underline: bool,
    pub white_space: WhiteSpace,
    pub white_space_nowrap: bool,
    pub word_break: WordBreak,
    pub text_overflow_ellipsis: bool,
    pub is_focused: bool,
    pub flex_direction: FlexDirection,
    pub flex_wrap: bool,
    pub flex_grow: f32,
    pub flex_shrink: f32,
    pub gap: f32,
    pub justify_content: JustifyContent,
    pub align_items: AlignItems,
    pub grid_template_columns: Vec<GridTrack>,
    pub custom_props: HashMap<String, String>,
}

impl Default for ComputedStyle {
    fn default() -> Self {
        Self {
            display: Display::Inline,
            position: Position::Static,
            visibility: Visibility::Visible,
            opacity: 1.0,
            transform_offscreen: false,
            box_sizing: BoxSizing::ContentBox,
            float_right: false,
            z_index: 0,
            top: Length::Auto,
            right: Length::Auto,
            bottom: Length::Auto,
            left: Length::Auto,
            width: Length::Auto,
            height: Length::Auto,
            min_width: Length::Px(0.0),
            min_height: Length::Px(0.0),
            max_width: Length::Auto,
            max_height: Length::Auto,
            margin: EdgeLengths::zero(),
            padding: EdgeSizes::default(),
            border_width: EdgeSizes::default(),
            border_color: Color::TRANSPARENT,
            border_top_color: None,
            border_right_color: None,
            border_bottom_color: None,
            border_left_color: None,
            border_radius: 0.0,
            border_collapse: BorderCollapse::Separate,
            border_spacing: 2.0,
            box_shadow: None,
            overflow_hidden: false,
            background_color: Color::TRANSPARENT,
            background_image: None,
            background_gradient: None,
            background_size: BackgroundSize::Auto,
            background_repeat: BackgroundRepeat::Repeat,
            object_fit: ObjectFit::Fill,
            mask_image: None,
            list_style_type: ListStyleType::None,
            color: Color::BLACK,
            font_size: 16.0,
            font_weight: FontWeight::Normal,
            font_family: FontFamily::Sans,
            line_height: 1.4,
            letter_spacing: 0.0,
            text_align: TextAlign::Left,
            text_underline: false,
            white_space: WhiteSpace::Normal,
            white_space_nowrap: false,
            word_break: WordBreak::Normal,
            text_overflow_ellipsis: false,
            is_focused: false,
            flex_direction: FlexDirection::Row,
            flex_wrap: false,
            flex_grow: 0.0,
            flex_shrink: 1.0,
            gap: 0.0,
            justify_content: JustifyContent::FlexStart,
            align_items: AlignItems::Stretch,
            grid_template_columns: Vec::new(),
            custom_props: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Specificity(pub u32, pub u32, pub u32);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttrMatcher {
    pub name: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimpleSelector {
    pub tag: Option<String>,
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub attrs: Vec<AttrMatcher>,
    pub is_root: bool,
    pub universal: bool,
    pub never_matches: bool,
    pub require_hover: bool,
    pub require_focus: bool,
    pub require_checked: bool,
    pub require_disabled: bool,
    pub not_classes: Vec<String>,
}

impl SimpleSelector {
    pub fn specificity(&self) -> Specificity {
        let id = if self.id.is_some() { 1 } else { 0 };
        let classes = self.classes.len() as u32
            + self.attrs.len() as u32
            + if self.is_root { 1 } else { 0 }
            + if self.require_hover { 1 } else { 0 }
            + if self.require_focus { 1 } else { 0 }
            + if self.require_checked { 1 } else { 0 }
            + if self.require_disabled { 1 } else { 0 };
        let tag = if self.tag.is_some() { 1 } else { 0 };
        Specificity(id, classes, tag)
    }

    pub fn matches_element(&self, el: &ElementData) -> bool {
        if self.require_hover || self.require_focus {
            return false;
        }
        self.matches_element_static(el)
    }

    pub fn matches_element_with_state(
        &self,
        el: &ElementData,
        node: NodeId,
        state: &InteractionState,
    ) -> bool {
        if self.require_hover && !state.hovered.contains(&node) {
            return false;
        }
        if self.require_focus && state.focused != Some(node) {
            return false;
        }
        self.matches_element_static(el)
    }

    fn matches_element_static(&self, el: &ElementData) -> bool {
        if self.never_matches {
            return false;
        }
        if self.require_checked && !el.has_attr("checked") {
            return false;
        }
        if self.require_disabled && !el.has_attr("disabled") {
            return false;
        }
        if self.is_root && el.tag != "html" {
            return false;
        }
        if let Some(ref tag) = self.tag {
            if &el.tag != tag {
                return false;
            }
        }
        if let Some(ref id) = self.id {
            if el.id.as_deref() != Some(id.as_str()) {
                return false;
            }
        }
        for cls in &self.classes {
            if !el.has_class(cls) {
                return false;
            }
        }
        for not_cls in &self.not_classes {
            if el.has_class(not_cls) {
                return false;
            }
        }
        for attr in &self.attrs {
            match el.attr(&attr.name) {
                None => return false,
                Some(actual) => {
                    if let Some(ref expected) = attr.value {
                        if actual != expected {
                            return false;
                        }
                    }
                }
            }
        }
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Combinator {
    Descendant,
    Child,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selector {
    pub parts: Vec<SimpleSelector>,
    pub combinators: Vec<Combinator>,
}

impl Selector {
    pub fn specificity(&self) -> Specificity {
        let mut id = 0;
        let mut class = 0;
        let mut tag = 0;
        for part in &self.parts {
            let s = part.specificity();
            id += s.0;
            class += s.1;
            tag += s.2;
        }
        Specificity(id, class, tag)
    }
}

#[derive(Debug, Clone)]
pub struct Declaration {
    pub name: String,
    pub value: String,
    pub important: bool,
}

#[derive(Debug, Clone, Default)]
pub struct MediaQuery {
    pub min_width: Option<f32>,
    pub max_width: Option<f32>,
    pub min_height: Option<f32>,
    pub max_height: Option<f32>,
    pub unsupported: bool,
}

impl MediaQuery {
    pub fn matches(&self, vp_w: f32, vp_h: f32) -> bool {
        if self.unsupported {
            return false;
        }
        if let Some(min_w) = self.min_width {
            if vp_w < min_w {
                return false;
            }
        }
        if let Some(max_w) = self.max_width {
            if vp_w > max_w {
                return false;
            }
        }
        if let Some(min_h) = self.min_height {
            if vp_h < min_h {
                return false;
            }
        }
        if let Some(max_h) = self.max_height {
            if vp_h > max_h {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone)]
pub struct Rule {
    pub selectors: Vec<Selector>,
    pub declarations: Vec<Declaration>,
    pub scope: Option<String>,
    pub media: Option<MediaQuery>,
}

#[derive(Debug, Clone, Default)]
pub struct Stylesheet {
    pub rules: Vec<Rule>,
}

pub type StyleMap = HashMap<NodeId, ComputedStyle>;

pub fn parse_selector_list(input: &str) -> Vec<Selector> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;

    for ch in input.chars() {
        match ch {
            '(' => {
                paren_depth += 1;
                cur.push(ch);
            }
            ')' => {
                paren_depth = paren_depth.saturating_sub(1);
                cur.push(ch);
            }
            '[' => {
                bracket_depth += 1;
                cur.push(ch);
            }
            ']' => {
                bracket_depth = bracket_depth.saturating_sub(1);
                cur.push(ch);
            }
            ',' if paren_depth == 0 && bracket_depth == 0 => {
                if let Some(sel) = parse_selector(cur.trim()) {
                    out.push(sel);
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    if let Some(sel) = parse_selector(cur.trim()) {
        out.push(sel);
    }
    out
}

pub fn parse_selector(input: &str) -> Option<Selector> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;

    for ch in trimmed.chars() {
        match ch {
            '(' => {
                paren_depth += 1;
                cur.push(ch);
            }
            ')' => {
                paren_depth = paren_depth.saturating_sub(1);
                cur.push(ch);
            }
            '[' => {
                bracket_depth += 1;
                cur.push(ch);
            }
            ']' => {
                bracket_depth = bracket_depth.saturating_sub(1);
                cur.push(ch);
            }
            '>' if paren_depth == 0 && bracket_depth == 0 => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
                tokens.push(">".to_string());
            }
            '+' | '~' if paren_depth == 0 && bracket_depth == 0 => {
                // Unsupported sibling combinators: mark selector non-matching so it never leaks.
                return None;
            }
            c if c.is_ascii_whitespace() && paren_depth == 0 && bracket_depth == 0 => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let mut parts = Vec::new();
    let mut combinators = Vec::new();
    let mut pending_child = false;

    for tok in tokens {
        if tok == ">" {
            pending_child = true;
            continue;
        }
        let simple = parse_simple_selector(&tok)?;
        if !parts.is_empty() {
            combinators.push(if pending_child {
                Combinator::Child
            } else {
                Combinator::Descendant
            });
        }
        parts.push(simple);
        pending_child = false;
    }

    if parts.is_empty() {
        None
    } else {
        Some(Selector { parts, combinators })
    }
}

fn parse_simple_selector(token: &str) -> Option<SimpleSelector> {
    if token.is_empty() {
        return None;
    }
    if token == "*" {
        return Some(SimpleSelector {
            tag: None,
            id: None,
            classes: Vec::new(),
            attrs: Vec::new(),
            is_root: false,
            universal: true,
            never_matches: false,
            require_hover: false,
            require_focus: false,
            require_checked: false,
            require_disabled: false,
            not_classes: Vec::new(),
        });
    }

    let mut tag = None;
    let mut id = None;
    let mut classes = Vec::new();
    let mut attrs = Vec::new();
    let mut is_root = false;
    let mut never_matches = false;
    let mut require_hover = false;
    let mut require_focus = false;
    let mut require_checked = false;
    let mut require_disabled = false;
    let mut not_classes = Vec::new();

    let bytes = token.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        match bytes[i] {
            b'#' => {
                i += 1;
                let start = i;
                while i < bytes.len()
                    && bytes[i] != b'.'
                    && bytes[i] != b'#'
                    && bytes[i] != b':'
                    && bytes[i] != b'['
                {
                    i += 1;
                }
                if i > start {
                    id = Some(token[start..i].to_string());
                }
            }
            b'.' => {
                i += 1;
                let start = i;
                while i < bytes.len()
                    && bytes[i] != b'.'
                    && bytes[i] != b'#'
                    && bytes[i] != b':'
                    && bytes[i] != b'['
                {
                    i += 1;
                }
                if i > start {
                    classes.push(token[start..i].to_string());
                }
            }
            b'[' => {
                i += 1;
                let start = i;
                while i < bytes.len() && bytes[i] != b']' {
                    i += 1;
                }
                let inner = token[start..i].trim();
                if i < bytes.len() && bytes[i] == b']' {
                    i += 1;
                }
                if let Some((k, v)) = inner.split_once('=') {
                    let name = k.trim().trim_end_matches(|c| c == '~' || c == '|' || c == '^' || c == '$' || c == '*').to_ascii_lowercase();
                    let val = v.trim().trim_matches(|c| c == '\'' || c == '"').to_string();
                    attrs.push(AttrMatcher {
                        name,
                        value: Some(val),
                    });
                } else if !inner.is_empty() {
                    attrs.push(AttrMatcher {
                        name: inner.to_ascii_lowercase(),
                        value: None,
                    });
                }
            }
            b':' => {
                i += 1;
                let is_double = i < bytes.len() && bytes[i] == b':';
                if is_double {
                    i += 1;
                }
                let start = i;
                while i < bytes.len()
                    && bytes[i] != b'.'
                    && bytes[i] != b'#'
                    && bytes[i] != b':'
                    && bytes[i] != b'['
                    && bytes[i] != b'('
                {
                    i += 1;
                }
                let pseudo = &token[start..i];
                let mut arg = None;
                if i < bytes.len() && bytes[i] == b'(' {
                    i += 1;
                    let arg_start = i;
                    let mut depth = 1usize;
                    while i < bytes.len() && depth > 0 {
                        if bytes[i] == b'(' {
                            depth += 1;
                        } else if bytes[i] == b')' {
                            depth -= 1;
                        }
                        if depth > 0 {
                            i += 1;
                        }
                    }
                    arg = Some(token[arg_start..i].trim().to_string());
                    if i < bytes.len() && bytes[i] == b')' {
                        i += 1;
                    }
                }

                if is_double {
                    // Pseudo-elements (::before, ::after, ::placeholder) do not match normal elements.
                    never_matches = true;
                } else {
                    match pseudo {
                        "root" => is_root = true,
                        "hover" => require_hover = true,
                        "focus" | "focus-visible" => require_focus = true,
                        "checked" => require_checked = true,
                        "disabled" => require_disabled = true,
                        "not" => {
                            if let Some(ref inner) = arg {
                                if let Some(cls) = inner.strip_prefix('.') {
                                    not_classes.push(cls.to_string());
                                }
                            }
                        }
                        // Other interactive / structural pseudo-classes do not match static resting state.
                        "active" | "focus-within" | "is" | "where" | "has" | "empty" => {
                            never_matches = true;
                        }
                        _ => {}
                    }
                }
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && bytes[i] != b'.'
                    && bytes[i] != b'#'
                    && bytes[i] != b':'
                    && bytes[i] != b'['
                {
                    i += 1;
                }
                if i > start {
                    let t = &token[start..i];
                    if t != "*" {
                        tag = Some(t.to_ascii_lowercase());
                    }
                }
            }
        }
    }

    if tag.is_none()
        && id.is_none()
        && classes.is_empty()
        && attrs.is_empty()
        && !is_root
        && !never_matches
        && !require_hover
        && !require_focus
        && !require_checked
        && !require_disabled
    {
        None
    } else {
        Some(SimpleSelector {
            tag,
            id,
            classes,
            attrs,
            is_root,
            universal: false,
            never_matches,
            require_hover,
            require_focus,
            require_checked,
            require_disabled,
            not_classes,
        })
    }
}

pub fn matches_selector(dom: &DomTree, node: NodeId, selector: &Selector) -> bool {
    let empty_state = InteractionState::default();
    matches_selector_with_state(dom, node, selector, &empty_state)
}

pub fn matches_selector_with_state(
    dom: &DomTree,
    node: NodeId,
    selector: &Selector,
    state: &InteractionState,
) -> bool {
    if selector.parts.is_empty() {
        return false;
    }
    matches_selector_at(dom, node, selector, selector.parts.len() - 1, state)
}

fn matches_selector_at(
    dom: &DomTree,
    node: NodeId,
    selector: &Selector,
    part_idx: usize,
    state: &InteractionState,
) -> bool {
    let Some(el) = dom.element(node) else {
        return false;
    };
    if !selector.parts[part_idx].matches_element_with_state(el, node, state) {
        return false;
    }
    if part_idx == 0 {
        return true;
    }

    let combinator = selector.combinators[part_idx - 1];
    match combinator {
        Combinator::Child => {
            if let Some(parent) = dom.get(node).parent {
                matches_selector_at(dom, parent, selector, part_idx - 1, state)
            } else {
                false
            }
        }
        Combinator::Descendant => {
            let mut ancestor = dom.get(node).parent;
            while let Some(anc_id) = ancestor {
                if matches_selector_at(dom, anc_id, selector, part_idx - 1, state) {
                    return true;
                }
                ancestor = dom.get(anc_id).parent;
            }
            false
        }
    }
}

fn strip_css_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("*/") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

pub fn parse_declarations(block: &str) -> Vec<Declaration> {
    let mut decls = Vec::new();
    let mut cur = String::new();
    let mut paren_depth = 0usize;
    let mut in_quote: Option<char> = None;

    for ch in block.chars() {
        if let Some(q) = in_quote {
            if ch == q {
                in_quote = None;
            }
            cur.push(ch);
            continue;
        }
        match ch {
            '\'' | '"' => {
                in_quote = Some(ch);
                cur.push(ch);
            }
            '(' => {
                paren_depth += 1;
                cur.push(ch);
            }
            ')' => {
                paren_depth = paren_depth.saturating_sub(1);
                cur.push(ch);
            }
            ';' if paren_depth == 0 => {
                push_decl(&mut decls, &cur);
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    push_decl(&mut decls, &cur);
    decls
}

fn push_decl(out: &mut Vec<Declaration>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let Some((name, raw_val)) = trimmed.split_once(':') else {
        return;
    };
    let prop = name.trim();
    if prop.is_empty() {
        return;
    }
    let prop_name = if prop.starts_with("--") {
        prop.to_string()
    } else {
        prop.to_ascii_lowercase()
    };
    let val_trimmed = raw_val.trim();
    let (value, important) = if let Some(stripped) = val_trimmed.strip_suffix("!important") {
        (stripped.trim().to_string(), true)
    } else {
        (val_trimmed.to_string(), false)
    };
    out.push(Declaration {
        name: prop_name,
        value,
        important,
    });
}

fn parse_media_query(cond: &str) -> MediaQuery {
    let lower = cond.to_ascii_lowercase();
    let mut mq = MediaQuery::default();
    let compact = lower.replace(' ', "");
    if lower.contains("print")
        || compact.contains("prefers-reduced-motion:reduce")
        || compact.contains("prefers-color-scheme:light")
    {
        mq.unsupported = true;
        return mq;
    }
    let mut rest = lower.as_str();
    while let Some(open) = rest.find('(') {
        let after = &rest[open + 1..];
        let Some(close) = after.find(')') else {
            break;
        };
        let feat = after[..close].trim();
        if let Some((k, v)) = feat.split_once(':') {
            let k = k.trim();
            let px = v.trim().strip_suffix("px").and_then(|n| n.trim().parse::<f32>().ok());
            match (k, px) {
                ("min-width", Some(val)) => mq.min_width = Some(val),
                ("max-width", Some(val)) => mq.max_width = Some(val),
                ("min-height", Some(val)) => mq.min_height = Some(val),
                ("max-height", Some(val)) => mq.max_height = Some(val),
                _ => {}
            }
        }
        rest = &after[close + 1..];
    }
    mq
}

pub fn parse_stylesheet(css: &str, scope: Option<String>) -> Stylesheet {
    let cleaned = strip_css_comments(css);
    let mut rules = Vec::new();
    parse_rules_block(&cleaned, scope.as_ref(), None, &mut rules);
    Stylesheet { rules }
}

fn parse_rules_block(
    cleaned: &str,
    scope: Option<&String>,
    media: Option<&MediaQuery>,
    rules: &mut Vec<Rule>,
) {
    let bytes = cleaned.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }

        if bytes[i] == b'@' {
            let at_start = i;
            while i < bytes.len() && bytes[i] != b'{' && bytes[i] != b';' {
                i += 1;
            }
            let header = cleaned[at_start..i].trim();
            if i < bytes.len() && bytes[i] == b';' {
                i += 1;
                continue;
            }
            if i < bytes.len() && bytes[i] == b'{' {
                i += 1;
                let inner_start = i;
                let mut depth = 1usize;
                while i < bytes.len() && depth > 0 {
                    if bytes[i] == b'{' {
                        depth += 1;
                    } else if bytes[i] == b'}' {
                        depth -= 1;
                    }
                    if depth > 0 {
                        i += 1;
                    }
                }
                let inner = &cleaned[inner_start..i];
                if i < bytes.len() && bytes[i] == b'}' {
                    i += 1;
                }
                if let Some(cond) = header.strip_prefix("@media") {
                    let mq = parse_media_query(cond.trim());
                    if !mq.unsupported {
                        parse_rules_block(inner, scope, Some(&mq), rules);
                    }
                }
            }
            continue;
        }

        let sel_start = i;
        while i < bytes.len() && bytes[i] != b'{' {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let sel_text = cleaned[sel_start..i].trim();
        i += 1; // skip '{'

        let body_start = i;
        let mut depth = 1usize;
        let mut in_quote: Option<u8> = None;
        while i < bytes.len() && depth > 0 {
            let b = bytes[i];
            if let Some(q) = in_quote {
                if b == q {
                    in_quote = None;
                }
            } else if b == b'\'' || b == b'"' {
                in_quote = Some(b);
            } else if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
            }
            if depth > 0 {
                i += 1;
            }
        }
        let body_text = &cleaned[body_start..i];
        if i < bytes.len() && bytes[i] == b'}' {
            i += 1;
        }

        let selectors = parse_selector_list(sel_text);
        let declarations = parse_declarations(body_text);
        if !selectors.is_empty() && !declarations.is_empty() {
            rules.push(Rule {
                selectors,
                declarations,
                scope: scope.cloned(),
                media: media.cloned(),
            });
        }
    }
}

/// Resolves `var(--name)` and `var(--name, fallback)` using `custom_props`.
pub fn resolve_var_references(value: &str, custom_props: &HashMap<String, String>) -> String {
    let mut current = value.to_string();
    for _ in 0..8 {
        let Some(pos) = current.find("var(") else {
            break;
        };
        let rest = &current[pos + 4..];
        let mut depth = 1usize;
        let mut end_rel = None;
        for (idx, ch) in rest.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end_rel = Some(idx);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end_rel else {
            break;
        };
        let inner = rest[..end].trim();
        let (var_name, fallback) = split_top_level_comma(inner);
        let replacement = custom_props
            .get(var_name.trim())
            .map(|s| s.as_str())
            .or_else(|| fallback.map(|f| f.trim()))
            .unwrap_or("");
        let mut next = String::with_capacity(current.len());
        next.push_str(&current[..pos]);
        next.push_str(replacement);
        next.push_str(&rest[end + 1..]);
        current = next;
    }
    current
}

fn split_top_level_comma(s: &str) -> (&str, Option<&str>) {
    let mut depth = 0usize;
    for (idx, ch) in s.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => return (&s[..idx], Some(&s[idx + 1..])),
            _ => {}
        }
    }
    (s, None)
}

pub fn parse_color(val: &str) -> Option<Color> {
    let s = val.trim().to_ascii_lowercase();
    if let Some(hex) = s.strip_prefix('#') {
        return match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
                Some(Color::rgb(r, g, b))
            }
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                Some(Color::rgb(r, g, b))
            }
            8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                Some(Color::rgba(r, g, b, a))
            }
            _ => None,
        };
    }

    if let Some(inner) = s.strip_prefix("rgba(").and_then(|v| v.strip_suffix(')')) {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() == 4 {
            let r = parts[0].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            let g = parts[1].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            let b = parts[2].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            let a_f = parts[3].parse::<f32>().ok()?;
            let a = if a_f <= 1.0 {
                (a_f.clamp(0.0, 1.0) * 255.0).round() as u8
            } else {
                a_f.clamp(0.0, 255.0) as u8
            };
            return Some(Color::rgba(r, g, b, a));
        }
    }

    if let Some(inner) = s.strip_prefix("rgb(").and_then(|v| v.strip_suffix(')')) {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() == 3 {
            let r = parts[0].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            let g = parts[1].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            let b = parts[2].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
            return Some(Color::rgb(r, g, b));
        }
    }

    if let Some(inner) = s
        .strip_prefix("hsla(")
        .or_else(|| s.strip_prefix("hsl("))
        .and_then(|v| v.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() == 3 || parts.len() == 4 {
            let h = parts[0]
                .trim_end_matches("deg")
                .parse::<f32>()
                .ok()?
                .rem_euclid(360.0);
            let sat = parts[1].trim_end_matches('%').parse::<f32>().ok()? / 100.0;
            let lig = parts[2].trim_end_matches('%').parse::<f32>().ok()? / 100.0;
            let alpha = if parts.len() == 4 {
                (parts[3].parse::<f32>().ok()?.clamp(0.0, 1.0) * 255.0).round() as u8
            } else {
                255
            };
            let (r, g, b) = hsl_to_rgb(h, sat.clamp(0.0, 1.0), lig.clamp(0.0, 1.0));
            return Some(Color::rgba(r, g, b, alpha));
        }
    }

    match s.as_str() {
        "transparent" => Some(Color::TRANSPARENT),
        "black" => Some(Color::BLACK),
        "white" => Some(Color::WHITE),
        "red" => Some(Color::rgb(239, 68, 68)),
        "green" => Some(Color::rgb(34, 197, 94)),
        "blue" => Some(Color::rgb(59, 130, 246)),
        "yellow" => Some(Color::rgb(234, 179, 8)),
        "orange" => Some(Color::rgb(249, 115, 22)),
        "purple" => Some(Color::rgb(168, 85, 247)),
        "cyan" | "aqua" => Some(Color::rgb(6, 182, 212)),
        "magenta" | "fuchsia" => Some(Color::rgb(217, 70, 239)),
        "pink" => Some(Color::rgb(236, 72, 153)),
        "gray" | "grey" => Some(Color::rgb(128, 128, 128)),
        "silver" => Some(Color::rgb(192, 192, 192)),
        "navy" => Some(Color::rgb(0, 0, 128)),
        "teal" => Some(Color::rgb(20, 184, 166)),
        "lime" => Some(Color::rgb(132, 204, 22)),
        _ => None,
    }
}

fn hsl_to_rgb(h: f32, s: f32, l: f32) -> (u8, u8, u8) {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = l - c / 2.0;
    let (r1, g1, b1) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    (
        ((r1 + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((g1 + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((b1 + m) * 255.0).round().clamp(0.0, 255.0) as u8,
    )
}

fn parse_linear_gradient(val: &str) -> Option<LinearGradient> {
    let pos = val.find("linear-gradient(")?;
    let rest = &val[pos + "linear-gradient(".len()..];
    let mut depth = 1usize;
    let mut end = None;
    for (idx, ch) in rest.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(idx);
                    break;
                }
            }
            _ => {}
        }
    }
    let inner = &rest[..end?];
    // Split top-level commas inside linear-gradient(...)
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut d = 0usize;
    for ch in inner.chars() {
        match ch {
            '(' => {
                d += 1;
                cur.push(ch);
            }
            ')' => {
                d = d.saturating_sub(1);
                cur.push(ch);
            }
            ',' if d == 0 => {
                parts.push(cur.trim().to_string());
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    if !cur.trim().is_empty() {
        parts.push(cur.trim().to_string());
    }

    let mut angle_deg = 180.0f32;
    let mut colors = Vec::new();
    for p in &parts {
        if let Some(deg) = p.strip_suffix("deg").and_then(|n| n.trim().parse::<f32>().ok()) {
            angle_deg = deg;
            continue;
        }
        // Color stop may end with percentage like "rgb(42, 76, 210) 0%".
        let candidate = p.trim();
        if let Some(col) = parse_color(candidate) {
            colors.push(col);
        } else if let Some(space_idx) = candidate.rfind(' ') {
            if let Some(col) = parse_color(candidate[..space_idx].trim()) {
                colors.push(col);
            }
        }
    }
    if colors.len() >= 2 {
        Some(LinearGradient {
            angle_deg,
            start: colors[0],
            end: *colors.last().unwrap(),
        })
    } else {
        None
    }
}

fn extract_url(val: &str) -> Option<String> {
    let pos = val.find("url(")?;
    let rest = &val[pos + 4..];
    // Handle quoted URLs that may contain parentheses inside data: URIs.
    let trimmed = rest.trim_start();
    if let Some(quote @ ('\'' | '"')) = trimmed.chars().next() {
        let after_q = &trimmed[1..];
        let end = after_q.find(quote)?;
        let raw = after_q[..end].trim();
        if raw.is_empty() {
            return None;
        }
        return Some(raw.to_string());
    }
    let end = rest.find(')')?;
    let raw = rest[..end].trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

fn parse_box_shadow(val: &str, font_size: f32, vp_w: f32, vp_h: f32) -> Option<BoxShadow> {
    let first = split_top_level_comma(val).0.trim();
    if first.eq_ignore_ascii_case("none") || first.is_empty() {
        return None;
    }
    let mut inset = false;
    let mut color = Color::rgba(0, 0, 0, 100);
    let mut lengths = Vec::new();
    for tok in split_whitespace_preserving_parens(first) {
        if tok.eq_ignore_ascii_case("inset") {
            inset = true;
        } else if let Some(col) = parse_color(&tok) {
            color = col;
        } else if let Some(px) =
            parse_length(&tok).and_then(|l| l.to_px(0.0, font_size, vp_w, vp_h))
        {
            lengths.push(px);
        }
    }
    if lengths.len() < 2 {
        return None;
    }
    Some(BoxShadow {
        offset_x: lengths[0],
        offset_y: lengths[1],
        blur: lengths.get(2).copied().unwrap_or(0.0).max(0.0),
        spread: lengths.get(3).copied().unwrap_or(0.0),
        color,
        inset,
    })
}

fn parse_grid_template_columns(val: &str) -> Vec<GridTrack> {
    let mut tracks = Vec::new();
    for tok in split_whitespace_preserving_parens(val) {
        let lower = tok.to_ascii_lowercase();
        if let Some(inner) = lower
            .strip_prefix("repeat(")
            .and_then(|s| s.strip_suffix(')'))
        {
            if let Some((cnt_s, track_s)) = inner.split_once(',') {
                if let Ok(cnt) = cnt_s.trim().parse::<usize>() {
                    if let Some(tr) = parse_single_grid_track(track_s.trim()) {
                        for _ in 0..cnt.min(24) {
                            tracks.push(tr);
                        }
                    }
                }
            }
        } else if let Some(tr) = parse_single_grid_track(&lower) {
            tracks.push(tr);
        }
    }
    tracks
}

fn parse_single_grid_track(tok: &str) -> Option<GridTrack> {
    if tok == "auto" {
        return Some(GridTrack::Auto);
    }
    if let Some(fr) = tok.strip_suffix("fr") {
        return fr.trim().parse::<f32>().ok().map(|v| GridTrack::Fr(v.max(0.0)));
    }
    if let Some(px) = tok.strip_suffix("px") {
        return px.trim().parse::<f32>().ok().map(|v| GridTrack::Px(v.max(0.0)));
    }
    None
}

pub fn parse_length(val: &str) -> Option<Length> {
    let s = val.trim().to_ascii_lowercase();
    if s == "auto" || s == "none" {
        return Some(Length::Auto);
    }
    if s == "0" {
        return Some(Length::Px(0.0));
    }
    if let Some(inner) = s.strip_prefix("calc(").and_then(|v| v.strip_suffix(')')) {
        return parse_calc(inner);
    }
    if let Some(num) = s.strip_suffix("px") {
        return num.trim().parse::<f32>().ok().map(Length::Px);
    }
    if let Some(num) = s.strip_suffix('%') {
        return num.trim().parse::<f32>().ok().map(Length::Percent);
    }
    if let Some(num) = s.strip_suffix("dvh").or_else(|| s.strip_suffix("vh")) {
        return num.trim().parse::<f32>().ok().map(Length::Vh);
    }
    if let Some(num) = s.strip_suffix("dvw").or_else(|| s.strip_suffix("vw")) {
        return num.trim().parse::<f32>().ok().map(Length::Vw);
    }
    if let Some(num) = s.strip_suffix("rem") {
        return num.trim().parse::<f32>().ok().map(|v| Length::Px(v * 16.0));
    }
    if let Some(num) = s.strip_suffix("em") {
        return num.trim().parse::<f32>().ok().map(Length::Em);
    }
    s.parse::<f32>().ok().map(Length::Px)
}

fn parse_calc(expr: &str) -> Option<Length> {
    let mut pct = 0.0f32;
    let mut vw = 0.0f32;
    let mut vh = 0.0f32;
    let mut px = 0.0f32;
    let mut sign = 1.0f32;
    let mut any = false;

    for tok in expr.split_whitespace() {
        if tok == "+" {
            sign = 1.0;
            continue;
        }
        if tok == "-" {
            sign = -1.0;
            continue;
        }
        if let Some(len) = parse_length(tok) {
            any = true;
            match len {
                Length::Px(v) => px += sign * v,
                Length::Percent(v) => pct += sign * v,
                Length::Vw(v) => vw += sign * v,
                Length::Vh(v) => vh += sign * v,
                Length::Em(v) => px += sign * v * 16.0,
                Length::Calc {
                    pct: p,
                    vw: w,
                    vh: h,
                    px: x,
                } => {
                    pct += sign * p;
                    vw += sign * w;
                    vh += sign * h;
                    px += sign * x;
                }
                Length::Auto => {}
            }
            sign = 1.0;
        }
    }

    if any {
        Some(Length::Calc { pct, vw, vh, px })
    } else {
        None
    }
}

fn split_whitespace_preserving_parens(val: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut depth = 0usize;
    for ch in val.chars() {
        match ch {
            '(' => {
                depth += 1;
                cur.push(ch);
            }
            ')' => {
                depth = depth.saturating_sub(1);
                cur.push(ch);
            }
            c if c.is_ascii_whitespace() && depth == 0 => {
                if !cur.is_empty() {
                    parts.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    parts
}

fn parse_edge_lengths(val: &str) -> Option<EdgeLengths> {
    let parts: Vec<Length> = split_whitespace_preserving_parens(val)
        .iter()
        .filter_map(|t| parse_length(t))
        .collect();
    match parts.as_slice() {
        [a] => Some(EdgeLengths { top: *a, right: *a, bottom: *a, left: *a }),
        [v, h] => Some(EdgeLengths { top: *v, right: *h, bottom: *v, left: *h }),
        [t, h, b] => Some(EdgeLengths { top: *t, right: *h, bottom: *b, left: *h }),
        [t, r, b, l] => Some(EdgeLengths { top: *t, right: *r, bottom: *b, left: *l }),
        _ => None,
    }
}

fn parse_edge_px(val: &str, font_size: f32, vp_w: f32, vp_h: f32) -> Option<EdgeSizes> {
    let parts: Vec<f32> = split_whitespace_preserving_parens(val)
        .iter()
        .filter_map(|t| parse_length(t))
        .filter_map(|l| l.to_px(vp_w, font_size, vp_w, vp_h))
        .collect();
    match parts.as_slice() {
        [a] => Some(EdgeSizes { top: *a, right: *a, bottom: *a, left: *a }),
        [v, h] => Some(EdgeSizes { top: *v, right: *h, bottom: *v, left: *h }),
        [t, h, b] => Some(EdgeSizes { top: *t, right: *h, bottom: *b, left: *h }),
        [t, r, b, l] => Some(EdgeSizes { top: *t, right: *r, bottom: *b, left: *l }),
        _ => None,
    }
}

fn user_agent_defaults(el: &ElementData, style: &mut ComputedStyle) {
    if el.attr("hidden").is_some() {
        style.display = Display::None;
        return;
    }

    match el.tag.as_str() {
        "head" | "style" | "script" | "title" | "meta" | "link" | "template" | "noscript" => {
            style.display = Display::None;
        }
        "table" => {
            style.display = Display::Table;
        }
        "thead" | "tbody" | "tfoot" => {
            style.display = Display::TableRowGroup;
        }
        "tr" => {
            style.display = Display::TableRow;
        }
        "th" | "td" => {
            style.display = Display::TableCell;
        }
        "html" | "body" | "div" | "section" | "article" | "main" | "header" | "footer"
        | "nav" | "aside" | "ul" | "ol" | "li" | "p" | "h1" | "h2" | "h3" | "h4" | "h5"
        | "h6" | "pre" | "hr" | "form" | "blockquote" | "figure" | "figcaption" => {
            style.display = Display::Block;
        }
        "a" | "span" | "strong" | "b" | "em" | "i" | "code" | "kbd" | "samp" | "tt" | "small"
        | "label" => {
            style.display = Display::Inline;
        }
        "button" | "input" | "textarea" | "select" | "img" | "svg" => {
            style.display = Display::InlineBlock;
        }
        _ => {
            style.display = Display::Block;
        }
    }

    match el.tag.as_str() {
        "body" => {
            style.background_color = Color::WHITE;
            style.color = Color::BLACK;
            style.margin = EdgeLengths {
                top: Length::Px(8.0),
                right: Length::Px(8.0),
                bottom: Length::Px(8.0),
                left: Length::Px(8.0),
            };
        }
        "h1" => {
            style.font_size = 32.0;
            style.font_weight = FontWeight::Bold;
            style.margin.top = Length::Px(12.0);
            style.margin.bottom = Length::Px(12.0);
        }
        "h2" => {
            style.font_size = 20.0;
            style.font_weight = FontWeight::Bold;
            style.margin.top = Length::Px(8.0);
            style.margin.bottom = Length::Px(8.0);
        }
        "h3" => {
            style.font_size = 16.0;
            style.font_weight = FontWeight::Bold;
            style.margin.top = Length::Px(6.0);
            style.margin.bottom = Length::Px(6.0);
        }
        "p" => {
            style.margin.top = Length::Px(6.0);
            style.margin.bottom = Length::Px(6.0);
        }
        "ul" => {
            style.margin.top = Length::Px(8.0);
            style.margin.bottom = Length::Px(8.0);
            style.padding.left = 28.0;
            style.list_style_type = ListStyleType::Disc;
        }
        "ol" => {
            style.margin.top = Length::Px(8.0);
            style.margin.bottom = Length::Px(8.0);
            style.padding.left = 28.0;
            style.list_style_type = ListStyleType::Decimal;
        }
        "li" => {
            style.margin.top = Length::Px(2.0);
            style.margin.bottom = Length::Px(2.0);
        }
        "table" => {
            style.border_collapse = BorderCollapse::Separate;
            style.border_spacing = 2.0;
            if let Some(cs) = el.attr("cellspacing").and_then(|v| v.parse::<f32>().ok()) {
                style.border_spacing = cs.max(0.0);
            }
            if let Some(b) = el.attr("border").and_then(|v| v.parse::<f32>().ok()) {
                if b > 0.0 {
                    style.border_width = EdgeSizes {
                        top: b,
                        right: b,
                        bottom: b,
                        left: b,
                    };
                    style.border_color = Color::rgb(136, 136, 136);
                }
            }
        }
        "th" => {
            style.font_weight = FontWeight::Bold;
            style.text_align = TextAlign::Center;
            style.padding = EdgeSizes {
                top: 6.0,
                right: 8.0,
                bottom: 6.0,
                left: 8.0,
            };
        }
        "td" => {
            style.padding = EdgeSizes {
                top: 6.0,
                right: 8.0,
                bottom: 6.0,
                left: 8.0,
            };
        }
        "hr" => {
            style.height = Length::Px(0.0);
            style.margin.top = Length::Px(12.0);
            style.margin.bottom = Length::Px(12.0);
            style.border_width.top = 1.0;
            style.border_top_color = Some(Color::rgb(136, 136, 136));
        }
        "blockquote" => {
            style.margin.top = Length::Px(12.0);
            style.margin.bottom = Length::Px(12.0);
            style.margin.left = Length::Px(16.0);
            style.margin.right = Length::Px(16.0);
            style.padding = EdgeSizes {
                top: 6.0,
                right: 12.0,
                bottom: 6.0,
                left: 16.0,
            };
            style.border_width.left = 3.0;
            style.border_left_color = Some(Color::rgb(120, 120, 120));
        }
        "pre" => {
            style.font_family = FontFamily::Monospace;
            style.white_space = WhiteSpace::Pre;
            style.margin.top = Length::Px(8.0);
            style.margin.bottom = Length::Px(8.0);
            style.padding = EdgeSizes {
                top: 10.0,
                right: 12.0,
                bottom: 10.0,
                left: 12.0,
            };
            style.background_color = Color::rgba(128, 128, 128, 36);
            style.border_radius = 4.0;
        }
        "code" | "kbd" | "samp" | "tt" => {
            style.font_family = FontFamily::Monospace;
        }
        "strong" | "b" => {
            style.font_weight = FontWeight::Bold;
        }
        "a" => {
            style.color = Color::rgb(76, 169, 251);
        }
        "input" => {
            let ty = el.attr("type").unwrap_or("text").to_ascii_lowercase();
            if ty == "hidden" {
                style.display = Display::None;
            } else if ty == "checkbox" || ty == "radio" {
                style.box_sizing = BoxSizing::BorderBox;
                style.width = Length::Px(16.0);
                style.height = Length::Px(16.0);
                style.background_color = Color::TRANSPARENT;
            } else {
                style.box_sizing = BoxSizing::BorderBox;
                style.background_color = Color::WHITE;
                style.color = Color::rgb(73, 80, 87);
            }
        }
        "textarea" => {
            style.box_sizing = BoxSizing::BorderBox;
            style.background_color = Color::WHITE;
            style.color = Color::rgb(73, 80, 87);
            style.border_width = EdgeSizes {
                top: 1.0,
                right: 1.0,
                bottom: 1.0,
                left: 1.0,
            };
            style.border_color = Color::rgb(136, 136, 136);
            style.padding = EdgeSizes {
                top: 6.0,
                right: 8.0,
                bottom: 6.0,
                left: 8.0,
            };
            style.border_radius = 4.0;
        }
        "select" => {
            style.box_sizing = BoxSizing::BorderBox;
            style.background_color = Color::rgb(37, 37, 39);
            style.color = Color::WHITE;
            style.border_width = EdgeSizes {
                top: 1.0,
                right: 1.0,
                bottom: 1.0,
                left: 1.0,
            };
            style.border_color = Color::rgb(70, 70, 73);
            style.padding = EdgeSizes {
                top: 4.0,
                right: 8.0,
                bottom: 4.0,
                left: 8.0,
            };
            style.border_radius = 4.0;
        }
        "button" => {
            style.box_sizing = BoxSizing::BorderBox;
            style.text_align = TextAlign::Center;
        }
        _ => {}
    }

    // Apply HTML width/height attributes on <img> and <svg> as default dimensions.
    if el.tag == "img" || el.tag == "svg" {
        if let Some(w) = el.attr("width").and_then(|v| v.parse::<f32>().ok()) {
            style.width = Length::Px(w);
        }
        if let Some(h) = el.attr("height").and_then(|v| v.parse::<f32>().ok()) {
            style.height = Length::Px(h);
        }
    }

    // Apply HTML bgcolor and width attributes on table elements.
    if matches!(el.tag.as_str(), "table" | "tr" | "td" | "th" | "body") {
        if let Some(bg) = el.attr("bgcolor").and_then(parse_color) {
            style.background_color = bg;
        }
    }
    if matches!(el.tag.as_str(), "table" | "td" | "th") {
        if let Some(w) = el.attr("width").and_then(parse_length) {
            style.width = w;
        }
    }
}

fn apply_declaration(
    style: &mut ComputedStyle,
    parent_style: &ComputedStyle,
    decl: &Declaration,
    vp_w: f32,
    vp_h: f32,
) {
    if decl.name.starts_with("--") {
        let resolved = resolve_var_references(&decl.value, &style.custom_props);
        style.custom_props.insert(decl.name.clone(), resolved);
        return;
    }

    let resolved = resolve_var_references(&decl.value, &style.custom_props);
    let v = resolved.trim();
    if v.is_empty() {
        return;
    }

    match decl.name.as_str() {
        "display" => match v.to_ascii_lowercase().as_str() {
            "block" | "list-item" => style.display = Display::Block,
            "inline" => style.display = Display::Inline,
            "inline-block" => style.display = Display::InlineBlock,
            "flex" | "inline-flex" => style.display = Display::Flex,
            "grid" | "inline-grid" => style.display = Display::Grid,
            "table" | "inline-table" => style.display = Display::Table,
            "table-row-group" | "table-header-group" | "table-footer-group" => {
                style.display = Display::TableRowGroup;
            }
            "table-row" => style.display = Display::TableRow,
            "table-cell" => style.display = Display::TableCell,
            "none" => style.display = Display::None,
            _ => {}
        },
        "border-collapse" => match v.to_ascii_lowercase().as_str() {
            "collapse" => style.border_collapse = BorderCollapse::Collapse,
            "separate" => style.border_collapse = BorderCollapse::Separate,
            _ => {}
        },
        "border-spacing" => {
            let first = v.split_whitespace().next().unwrap_or(v);
            if let Some(px) =
                parse_length(first).and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h))
            {
                style.border_spacing = px.max(0.0);
            }
        }
        "list-style-type" | "list-style" => {
            let lower = v.to_ascii_lowercase();
            for tok in lower.split_whitespace() {
                match tok {
                    "none" => style.list_style_type = ListStyleType::None,
                    "disc" => style.list_style_type = ListStyleType::Disc,
                    "circle" => style.list_style_type = ListStyleType::Circle,
                    "square" => style.list_style_type = ListStyleType::Square,
                    "decimal" => style.list_style_type = ListStyleType::Decimal,
                    _ => {}
                }
            }
        }
        "object-fit" => match v.to_ascii_lowercase().as_str() {
            "fill" => style.object_fit = ObjectFit::Fill,
            "contain" => style.object_fit = ObjectFit::Contain,
            "cover" => style.object_fit = ObjectFit::Cover,
            "none" => style.object_fit = ObjectFit::None,
            "scale-down" => style.object_fit = ObjectFit::ScaleDown,
            _ => {}
        },
        "background-size" => match v.to_ascii_lowercase().as_str() {
            "cover" => style.background_size = BackgroundSize::Cover,
            "contain" => style.background_size = BackgroundSize::Contain,
            "auto" => style.background_size = BackgroundSize::Auto,
            _ => {}
        },
        "background-repeat" => match v.to_ascii_lowercase().as_str() {
            "no-repeat" => style.background_repeat = BackgroundRepeat::NoRepeat,
            "repeat-x" => style.background_repeat = BackgroundRepeat::RepeatX,
            "repeat-y" => style.background_repeat = BackgroundRepeat::RepeatY,
            "repeat" => style.background_repeat = BackgroundRepeat::Repeat,
            _ => {}
        },
        "word-break" => match v.to_ascii_lowercase().as_str() {
            "break-all" => style.word_break = WordBreak::BreakAll,
            "keep-all" => style.word_break = WordBreak::KeepAll,
            "break-word" => style.word_break = WordBreak::BreakWord,
            "normal" => style.word_break = WordBreak::Normal,
            _ => {}
        },
        "overflow-wrap" | "word-wrap" => match v.to_ascii_lowercase().as_str() {
            "break-word" | "anywhere" => style.word_break = WordBreak::BreakWord,
            "normal" => style.word_break = WordBreak::Normal,
            _ => {}
        },
        "font-family" => {
            let lower = v.to_ascii_lowercase();
            if lower.contains("mono")
                || lower.contains("courier")
                || lower.contains("consolas")
                || lower.contains("menlo")
                || lower.contains("fira code")
                || lower.contains("jetbrains")
            {
                style.font_family = FontFamily::Monospace;
            } else if lower.contains("serif") && !lower.contains("sans-serif") {
                style.font_family = FontFamily::Serif;
            } else {
                style.font_family = FontFamily::Sans;
            }
        }
        "grid-template-columns" => {
            style.grid_template_columns = parse_grid_template_columns(v);
        }
        "overflow" | "overflow-x" | "overflow-y" => {
            let lower = v.to_ascii_lowercase();
            style.overflow_hidden =
                matches!(lower.as_str(), "hidden" | "clip" | "auto" | "scroll");
        }
        "box-shadow" => {
            style.box_shadow = parse_box_shadow(v, style.font_size, vp_w, vp_h);
        }
        "mask" | "mask-image" | "-webkit-mask" | "-webkit-mask-image" => {
            if v.eq_ignore_ascii_case("none") {
                style.mask_image = None;
            } else if let Some(url) = extract_url(v) {
                style.mask_image = Some(url);
            }
        }
        "text-decoration" => {
            let lower = v.to_ascii_lowercase();
            if lower.contains("none") {
                style.text_underline = false;
            } else if lower.contains("underline") {
                style.text_underline = true;
            } else if lower == "inherit" {
                style.text_underline = parent_style.text_underline;
            }
        }
        "letter-spacing" => {
            if v.eq_ignore_ascii_case("normal") {
                style.letter_spacing = 0.0;
            } else if let Some(px) =
                parse_length(v).and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h))
            {
                style.letter_spacing = px;
            }
        }
        "white-space" => match v.to_ascii_lowercase().as_str() {
            "nowrap" => {
                style.white_space = WhiteSpace::Nowrap;
                style.white_space_nowrap = true;
            }
            "pre" => {
                style.white_space = WhiteSpace::Pre;
                style.white_space_nowrap = false;
            }
            "pre-wrap" | "pre-line" => {
                style.white_space = WhiteSpace::PreWrap;
                style.white_space_nowrap = false;
            }
            _ => {
                style.white_space = WhiteSpace::Normal;
                style.white_space_nowrap = false;
            }
        },
        "text-overflow" => {
            style.text_overflow_ellipsis = v.eq_ignore_ascii_case("ellipsis");
        }
        "position" => match v.to_ascii_lowercase().as_str() {
            "static" | "unset" => style.position = Position::Static,
            "relative" => style.position = Position::Relative,
            "absolute" => style.position = Position::Absolute,
            "fixed" => style.position = Position::Fixed,
            "sticky" => style.position = Position::Sticky,
            _ => {}
        },
        "visibility" => match v.to_ascii_lowercase().as_str() {
            "hidden" | "collapse" => style.visibility = Visibility::Hidden,
            "visible" => style.visibility = Visibility::Visible,
            _ => {}
        },
        "opacity" => {
            if let Ok(op) = v.parse::<f32>() {
                style.opacity = op.clamp(0.0, 1.0);
            }
        }
        "transform" => {
            let lower = v.to_ascii_lowercase();
            style.transform_offscreen =
                lower.contains("translatex(-100%") || lower.contains("translatey(100%");
        }
        "box-sizing" => match v.to_ascii_lowercase().as_str() {
            "border-box" => style.box_sizing = BoxSizing::BorderBox,
            "content-box" => style.box_sizing = BoxSizing::ContentBox,
            _ => {}
        },
        "float" => {
            style.float_right = v.eq_ignore_ascii_case("right");
        }
        "z-index" => {
            if let Ok(z) = v.parse::<i32>() {
                style.z_index = z;
            }
        }
        "top" => {
            if let Some(l) = parse_length(v) {
                style.top = l;
            }
        }
        "right" => {
            if let Some(l) = parse_length(v) {
                style.right = l;
            }
        }
        "bottom" => {
            if let Some(l) = parse_length(v) {
                style.bottom = l;
            }
        }
        "left" => {
            if let Some(l) = parse_length(v) {
                style.left = l;
            }
        }
        "inset" => {
            if let Some(edges) = parse_edge_lengths(v) {
                style.top = edges.top;
                style.right = edges.right;
                style.bottom = edges.bottom;
                style.left = edges.left;
            }
        }
        "width" => {
            if let Some(l) = parse_length(v) {
                style.width = l;
            }
        }
        "height" => {
            if let Some(l) = parse_length(v) {
                style.height = l;
            }
        }
        "min-width" => {
            if let Some(l) = parse_length(v) {
                style.min_width = l;
            }
        }
        "min-height" => {
            if let Some(l) = parse_length(v) {
                style.min_height = l;
            }
        }
        "max-width" => {
            if let Some(l) = parse_length(v) {
                style.max_width = l;
            }
        }
        "max-height" => {
            if let Some(l) = parse_length(v) {
                style.max_height = l;
            }
        }
        "margin" => {
            if let Some(m) = parse_edge_lengths(v) {
                style.margin = m;
            }
        }
        "margin-top" => {
            if let Some(l) = parse_length(v) {
                style.margin.top = l;
            }
        }
        "margin-right" => {
            if let Some(l) = parse_length(v) {
                style.margin.right = l;
            }
        }
        "margin-bottom" => {
            if let Some(l) = parse_length(v) {
                style.margin.bottom = l;
            }
        }
        "margin-left" => {
            if let Some(l) = parse_length(v) {
                style.margin.left = l;
            }
        }
        "padding" => {
            if let Some(p) = parse_edge_px(v, style.font_size, vp_w, vp_h) {
                style.padding = p;
            }
        }
        "padding-top" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(vp_w, style.font_size, vp_w, vp_h)) {
                style.padding.top = px;
            }
        }
        "padding-right" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(vp_w, style.font_size, vp_w, vp_h)) {
                style.padding.right = px;
            }
        }
        "padding-bottom" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(vp_w, style.font_size, vp_w, vp_h)) {
                style.padding.bottom = px;
            }
        }
        "padding-left" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(vp_w, style.font_size, vp_w, vp_h)) {
                style.padding.left = px;
            }
        }
        "border" => {
            if v.eq_ignore_ascii_case("none") || v == "0" {
                style.border_width = EdgeSizes::default();
            } else {
                for tok in split_whitespace_preserving_parens(v) {
                    if let Some(col) = parse_color(&tok) {
                        style.border_color = col;
                    } else if let Some(px) = parse_length(&tok)
                        .and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h))
                    {
                        style.border_width = EdgeSizes {
                            top: px,
                            right: px,
                            bottom: px,
                            left: px,
                        };
                    }
                }
            }
        }
        "border-width" => {
            if let Some(b) = parse_edge_px(v, style.font_size, vp_w, vp_h) {
                style.border_width = b;
            }
        }
        "border-top" | "border-right" | "border-bottom" | "border-left" => {
            let mut width = 0.0;
            let mut side_col = None;
            for tok in split_whitespace_preserving_parens(v) {
                if let Some(col) = parse_color(&tok) {
                    side_col = Some(col);
                } else if let Some(px) = parse_length(&tok)
                    .and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h))
                {
                    width = px;
                }
            }
            match decl.name.as_str() {
                "border-top" => {
                    style.border_width.top = width;
                    if let Some(c) = side_col {
                        style.border_top_color = Some(c);
                    }
                }
                "border-right" => {
                    style.border_width.right = width;
                    if let Some(c) = side_col {
                        style.border_right_color = Some(c);
                    }
                }
                "border-bottom" => {
                    style.border_width.bottom = width;
                    if let Some(c) = side_col {
                        style.border_bottom_color = Some(c);
                    }
                }
                "border-left" => {
                    style.border_width.left = width;
                    if let Some(c) = side_col {
                        style.border_left_color = Some(c);
                    }
                }
                _ => {}
            }
        }
        "border-top-color" => {
            if let Some(col) = parse_color(v) {
                style.border_top_color = Some(col);
            }
        }
        "border-right-color" => {
            if let Some(col) = parse_color(v) {
                style.border_right_color = Some(col);
            }
        }
        "border-bottom-color" => {
            if let Some(col) = parse_color(v) {
                style.border_bottom_color = Some(col);
            }
        }
        "border-left-color" => {
            if let Some(col) = parse_color(v) {
                style.border_left_color = Some(col);
            }
        }
        "border-color" => {
            if v.eq_ignore_ascii_case("currentcolor") {
                style.border_color = style.color;
            } else if let Some(col) = parse_color(v) {
                style.border_color = col;
            }
        }
        "border-radius" => {
            let first = v.split_whitespace().next().unwrap_or(v);
            if let Some(px) = parse_length(first).and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h)) {
                style.border_radius = px.max(0.0);
            }
        }
        "background" => {
            if let Some(grad) = parse_linear_gradient(v) {
                style.background_gradient = Some(grad);
            }
            if let Some(url) = extract_url(v) {
                style.background_image = Some(url);
            } else if v.contains("none") {
                style.background_image = None;
            }
            let lower = v.to_ascii_lowercase();
            if lower.contains("no-repeat") {
                style.background_repeat = BackgroundRepeat::NoRepeat;
            } else if lower.contains("repeat-x") {
                style.background_repeat = BackgroundRepeat::RepeatX;
            } else if lower.contains("repeat-y") {
                style.background_repeat = BackgroundRepeat::RepeatY;
            }
            if lower.contains("cover") {
                style.background_size = BackgroundSize::Cover;
            } else if lower.contains("contain") {
                style.background_size = BackgroundSize::Contain;
            }
            if let Some(col) = parse_color(v) {
                style.background_color = col;
            } else {
                for tok in split_whitespace_preserving_parens(v) {
                    if let Some(col) = parse_color(&tok) {
                        style.background_color = col;
                        break;
                    }
                }
            }
        }
        "background-color" => {
            if let Some(col) = parse_color(v) {
                style.background_color = col;
            }
        }
        "background-image" => {
            if v.eq_ignore_ascii_case("none") {
                style.background_image = None;
                style.background_gradient = None;
            } else {
                if let Some(grad) = parse_linear_gradient(v) {
                    style.background_gradient = Some(grad);
                }
                if let Some(url) = extract_url(v) {
                    style.background_image = Some(url);
                }
            }
        }
        "color" => {
            if v.eq_ignore_ascii_case("inherit") {
                style.color = parent_style.color;
            } else if let Some(col) = parse_color(v) {
                style.color = col;
            }
        }
        "font-size" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(16.0, style.font_size, vp_w, vp_h)) {
                style.font_size = px.clamp(8.0, 96.0);
            }
        }
        "font-weight" => match v.to_ascii_lowercase().as_str() {
            "bold" | "600" | "700" | "800" | "900" => style.font_weight = FontWeight::Bold,
            "normal" | "400" | "500" => style.font_weight = FontWeight::Normal,
            _ => {}
        },
        "line-height" => {
            if let Ok(mult) = v.parse::<f32>() {
                style.line_height = mult.clamp(1.0, 4.0);
            } else if let Some(px) = parse_length(v).and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h)) {
                if style.font_size > 0.0 {
                    style.line_height = (px / style.font_size).clamp(1.0, 5.0);
                }
            }
        }
        "text-align" => match v.to_ascii_lowercase().as_str() {
            "left" => style.text_align = TextAlign::Left,
            "center" => style.text_align = TextAlign::Center,
            "right" => style.text_align = TextAlign::Right,
            _ => {}
        },
        "flex-direction" => match v.to_ascii_lowercase().as_str() {
            "row" => style.flex_direction = FlexDirection::Row,
            "column" => style.flex_direction = FlexDirection::Column,
            _ => {}
        },
        "flex-wrap" => {
            style.flex_wrap = v.to_ascii_lowercase().starts_with("wrap");
        }
        "flex-grow" => {
            if let Ok(g) = v.parse::<f32>() {
                style.flex_grow = g.max(0.0);
            }
        }
        "flex-shrink" => {
            if let Ok(s) = v.parse::<f32>() {
                style.flex_shrink = s.max(0.0);
            }
        }
        "flex" => {
            if v.eq_ignore_ascii_case("none") {
                style.flex_grow = 0.0;
                style.flex_shrink = 0.0;
            } else if let Some(first) = v.split_whitespace().next() {
                if let Ok(g) = first.parse::<f32>() {
                    style.flex_grow = g.max(0.0);
                }
            }
        }
        "gap" => {
            if let Some(px) = parse_length(v).and_then(|l| l.to_px(0.0, style.font_size, vp_w, vp_h)) {
                style.gap = px.max(0.0);
            }
        }
        "justify-content" => match v.to_ascii_lowercase().as_str() {
            "flex-start" | "start" => style.justify_content = JustifyContent::FlexStart,
            "center" => style.justify_content = JustifyContent::Center,
            "flex-end" | "end" => style.justify_content = JustifyContent::FlexEnd,
            "space-between" => style.justify_content = JustifyContent::SpaceBetween,
            "space-around" => style.justify_content = JustifyContent::SpaceAround,
            _ => {}
        },
        "align-items" => match v.to_ascii_lowercase().as_str() {
            "stretch" => style.align_items = AlignItems::Stretch,
            "flex-start" | "start" => style.align_items = AlignItems::FlexStart,
            "center" | "baseline" => style.align_items = AlignItems::Center,
            "flex-end" | "end" => style.align_items = AlignItems::FlexEnd,
            _ => {}
        },
        "place-items" => {
            if v.eq_ignore_ascii_case("center") {
                style.align_items = AlignItems::Center;
                style.justify_content = JustifyContent::Center;
            }
        }
        _ => {}
    }
}

pub fn resolve_styles(
    dom: &DomTree,
    stylesheets: &[Stylesheet],
    viewport_scope: Option<&str>,
) -> StyleMap {
    resolve_styles_with_viewport(dom, stylesheets, viewport_scope, 1280.0, 800.0)
}

/// Resolves computed styles for every node in `dom` using the provided stylesheets,
/// viewport dimensions (for `@media` queries and `vh`/`vw`), and optional Shadow CSS scope.
pub fn resolve_styles_with_viewport(
    dom: &DomTree,
    stylesheets: &[Stylesheet],
    viewport_scope: Option<&str>,
    vp_w: f32,
    vp_h: f32,
) -> StyleMap {
    let state = InteractionState::default();
    resolve_styles_with_state(dom, stylesheets, viewport_scope, vp_w, vp_h, &state)
}

/// Resolves computed styles including live interactive `:hover` and `:focus` state.
pub fn resolve_styles_with_state(
    dom: &DomTree,
    stylesheets: &[Stylesheet],
    viewport_scope: Option<&str>,
    vp_w: f32,
    vp_h: f32,
    state: &InteractionState,
) -> StyleMap {
    let mut map = StyleMap::new();
    let root_style = ComputedStyle::default();
    resolve_node(
        dom,
        dom.document(),
        &root_style,
        stylesheets,
        viewport_scope,
        vp_w,
        vp_h,
        state,
        &mut map,
    );
    map
}

fn rule_matches_scope(
    rule_scope: Option<&str>,
    node_scope: Option<&str>,
    viewport_scope: Option<&str>,
) -> bool {
    match rule_scope {
        Some(rs) => node_scope == Some(rs) || (node_scope.is_none() && viewport_scope == Some(rs)),
        None => node_scope.is_none() || node_scope == viewport_scope,
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_node(
    dom: &DomTree,
    node: NodeId,
    parent_style: &ComputedStyle,
    stylesheets: &[Stylesheet],
    viewport_scope: Option<&str>,
    vp_w: f32,
    vp_h: f32,
    state: &InteractionState,
    out: &mut StyleMap,
) {
    let mut style = ComputedStyle::default();
    style.color = parent_style.color;
    style.font_size = parent_style.font_size;
    style.font_weight = parent_style.font_weight;
    style.font_family = parent_style.font_family;
    style.line_height = parent_style.line_height;
    style.letter_spacing = parent_style.letter_spacing;
    style.text_align = parent_style.text_align;
    style.text_underline = parent_style.text_underline;
    style.white_space = parent_style.white_space;
    style.white_space_nowrap = parent_style.white_space_nowrap;
    style.word_break = parent_style.word_break;
    style.list_style_type = parent_style.list_style_type;
    style.border_collapse = parent_style.border_collapse;
    style.border_spacing = parent_style.border_spacing;
    style.visibility = parent_style.visibility;
    style.is_focused = state.focused == Some(node);
    style.custom_props = parent_style.custom_props.clone();

    match &dom.get(node).data {
        NodeData::Document => {
            style.display = Display::Block;
        }
        NodeData::Text(_) => {
            style.display = Display::Inline;
        }
        NodeData::Element(el) => {
            user_agent_defaults(el, &mut style);

            let node_scope = dom.effective_shadow_scope(node);
            let mut matched: Vec<(bool, u8, Specificity, usize, &Declaration)> = Vec::new();
            let mut order = 0usize;

            for sheet in stylesheets {
                for rule in &sheet.rules {
                    if let Some(ref mq) = rule.media {
                        if !mq.matches(vp_w, vp_h) {
                            order += 1;
                            continue;
                        }
                    }
                    if !rule_matches_scope(rule.scope.as_deref(), node_scope, viewport_scope) {
                        order += 1;
                        continue;
                    }
                    let mut best_spec: Option<Specificity> = None;
                    for sel in &rule.selectors {
                        if matches_selector_with_state(dom, node, sel, state) {
                            let spec = sel.specificity();
                            if best_spec.map(|b| spec > b).unwrap_or(true) {
                                best_spec = Some(spec);
                            }
                        }
                    }
                    if let Some(spec) = best_spec {
                        for decl in &rule.declarations {
                            matched.push((decl.important, 0, spec, order, decl));
                        }
                    }
                    order += 1;
                }
            }

            let inline_decls = el
                .attr("style")
                .map(parse_declarations)
                .unwrap_or_default();
            for decl in &inline_decls {
                matched.push((decl.important, 1, Specificity(0, 0, 0), order, decl));
                order += 1;
            }

            matched.sort_by_key(|(imp, origin, spec, ord, _)| (*imp, *origin, *spec, *ord));

            // Apply custom properties first so var() references in the same rule see updated tokens.
            for (_, _, _, _, decl) in &matched {
                if decl.name.starts_with("--") {
                    apply_declaration(&mut style, parent_style, decl, vp_w, vp_h);
                }
            }
            for (_, _, _, _, decl) in &matched {
                if !decl.name.starts_with("--") {
                    apply_declaration(&mut style, parent_style, decl, vp_w, vp_h);
                }
            }
            if el.has_attr("hidden") && !inline_decls.iter().any(|d| d.name == "display") {
                style.display = Display::None;
            }
        }
    }

    let style_for_children = style.clone();
    out.insert(node, style);

    for &child in &dom.get(node).children {
        resolve_node(
            dom,
            child,
            &style_for_children,
            stylesheets,
            viewport_scope,
            vp_w,
            vp_h,
            state,
            out,
        );
    }
}
