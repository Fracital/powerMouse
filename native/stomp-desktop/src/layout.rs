use crate::css::{
    AlignItems, BoxSizing, ComputedStyle, Display, EdgeSizes, FlexDirection, FontWeight, GridTrack,
    JustifyContent, Length, Position, StyleMap, TextAlign, Visibility,
};
use crate::dom::{DomTree, NodeData, NodeId};
use crate::font::global_fonts;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Rect {
    pub fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.x + self.width && py >= self.y && py <= self.y + self.height
    }

    pub fn expanded_by(&self, edge: EdgeSizes) -> Rect {
        Rect {
            x: self.x - edge.left,
            y: self.y - edge.top,
            width: self.width + edge.left + edge.right,
            height: self.height + edge.top + edge.bottom,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct BoxDimensions {
    pub content: Rect,
    pub padding: EdgeSizes,
    pub border: EdgeSizes,
    pub margin: EdgeSizes,
}

impl BoxDimensions {
    pub fn padding_box(&self) -> Rect {
        self.content.expanded_by(self.padding)
    }

    pub fn border_box(&self) -> Rect {
        self.padding_box().expanded_by(self.border)
    }

    pub fn margin_box(&self) -> Rect {
        self.border_box().expanded_by(self.margin)
    }
}

#[derive(Debug, Clone)]
pub struct TextLine {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub text: String,
    pub is_placeholder: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoxKind {
    Block,
    Flex,
    Inline,
    InlineBlock,
    Text,
    Image(String),
    Svg,
    Input,
}

#[derive(Debug, Clone)]
pub struct LayoutBox {
    pub node: NodeId,
    pub kind: BoxKind,
    pub dimensions: BoxDimensions,
    pub style: ComputedStyle,
    pub lines: Vec<TextLine>,
    pub children: Vec<LayoutBox>,
}

/// Immutable input constraints passed into layout algorithms (Blink LayoutNG ConstraintSpace).
#[derive(Debug, Clone, Copy)]
pub struct ConstraintSpace {
    pub available_width: f32,
    pub available_height: f32,
    pub viewport_width: f32,
    pub viewport_height: f32,
    /// Padding box of the nearest positioned ancestor (`position != Static`) for `position: absolute`.
    pub abs_containing_block: Rect,
    pub shrink_to_fit: bool,
}

pub fn char_advance(font_size: f32) -> f32 {
    global_fonts().measure_text("M", font_size, false, 0.0)
}

pub fn measure_text_width(text: &str, font_size: f32) -> f32 {
    global_fonts().measure_text(text, font_size, false, 0.0)
}

pub fn measure_styled_text(text: &str, style: &ComputedStyle) -> f32 {
    let bold = style.font_weight == FontWeight::Bold;
    global_fonts().measure_text(text, style.font_size, bold, style.letter_spacing)
}

fn collapse_whitespace(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_ascii_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

#[allow(clippy::too_many_arguments)]
fn wrap_text(
    text: &str,
    max_width: f32,
    style: &ComputedStyle,
    shrink_to_fit: bool,
    box_width: f32,
    origin_x: f32,
    origin_y: f32,
    is_placeholder: bool,
) -> (Vec<TextLine>, f32, f32) {
    let collapsed = collapse_whitespace(text);
    if collapsed.is_empty() {
        return (Vec::new(), 0.0, 0.0);
    }

    let font_size = style.font_size;
    let line_h = (font_size * style.line_height).ceil().max(font_size);
    let limit = max_width.max(char_advance(font_size));
    let mut wrapped: Vec<String> = Vec::new();

    if style.white_space_nowrap {
        let mut line = collapsed;
        if style.text_overflow_ellipsis && measure_styled_text(&line, style) > limit {
            while !line.is_empty() && measure_styled_text(&format!("{}...", line), style) > limit {
                line.pop();
            }
            line.push_str("...");
        }
        wrapped.push(line);
    } else {
        let mut current = String::new();
        for word in collapsed.split(' ') {
            let candidate = if current.is_empty() {
                word.to_string()
            } else {
                format!("{} {}", current, word)
            };
            if measure_styled_text(&candidate, style) <= limit || current.is_empty() {
                current = candidate;
            } else {
                wrapped.push(current);
                current = word.to_string();
            }
        }
        if !current.is_empty() {
            wrapped.push(current);
        }
    }

    let mut widths = Vec::with_capacity(wrapped.len());
    let mut widest = 0.0f32;
    for line_str in &wrapped {
        let w = measure_styled_text(line_str, style);
        if w > widest {
            widest = w;
        }
        widths.push(w);
    }

    // When shrink-to-fit is active, align within the intrinsic text width so flex
    // centering does not double-offset the text inside its own box.
    let align_width = if shrink_to_fit {
        widest
    } else if box_width > 0.0 {
        box_width
    } else {
        limit
    };

    let mut lines = Vec::with_capacity(wrapped.len());
    for (idx, (line_str, w)) in wrapped.into_iter().zip(widths.into_iter()).enumerate() {
        let x_offset = match style.text_align {
            TextAlign::Left => 0.0,
            TextAlign::Center => ((align_width - w) * 0.5).max(0.0),
            TextAlign::Right => (align_width - w).max(0.0),
        };
        let glyph_y_offset = ((line_h - font_size) * 0.5).max(0.0);
        lines.push(TextLine {
            x: origin_x + x_offset,
            y: origin_y + (idx as f32) * line_h + glyph_y_offset,
            width: w,
            height: line_h,
            text: line_str,
            is_placeholder,
        });
    }

    let total_h = lines.len() as f32 * line_h;
    (lines, widest, total_h)
}

fn resolve_margins(style: &ComputedStyle, space: ConstraintSpace) -> (EdgeSizes, bool, bool) {
    let top = style
        .margin
        .top
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
        .unwrap_or(0.0);
    let bottom = style
        .margin
        .bottom
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
        .unwrap_or(0.0);
    let left_auto = matches!(style.margin.left, Length::Auto);
    let right_auto = matches!(style.margin.right, Length::Auto);
    let left = style
        .margin
        .left
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
        .unwrap_or(0.0);
    let right = style
        .margin
        .right
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
        .unwrap_or(0.0);
    (
        EdgeSizes {
            top,
            right,
            bottom,
            left,
        },
        left_auto,
        right_auto,
    )
}

pub fn translate_subtree(b: &mut LayoutBox, dx: f32, dy: f32) {
    if dx == 0.0 && dy == 0.0 {
        return;
    }
    b.dimensions.content.x += dx;
    b.dimensions.content.y += dy;
    for line in &mut b.lines {
        line.x += dx;
        line.y += dy;
    }
    for child in &mut b.children {
        translate_subtree(child, dx, dy);
    }
}

/// Computes the complete `LayoutBox` tree for `dom` inside the given viewport dimensions.
pub fn layout_tree(
    dom: &DomTree,
    styles: &StyleMap,
    viewport_width: f32,
    viewport_height: f32,
) -> LayoutBox {
    let root_node = dom.body().unwrap_or_else(|| dom.document());
    let viewport_rect = Rect {
        x: 0.0,
        y: 0.0,
        width: viewport_width,
        height: viewport_height,
    };
    let space = ConstraintSpace {
        available_width: viewport_width,
        available_height: viewport_height,
        viewport_width,
        viewport_height,
        abs_containing_block: viewport_rect,
        shrink_to_fit: false,
    };
    let mut root = layout_node(dom, styles, root_node, space, 0.0, 0.0)
        .unwrap_or_else(|| LayoutBox {
            node: root_node,
            kind: BoxKind::Block,
            dimensions: BoxDimensions {
                content: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: viewport_width,
                    height: viewport_height,
                },
                ..Default::default()
            },
            style: ComputedStyle::default(),
            lines: Vec::new(),
            children: Vec::new(),
        });

    if root.dimensions.content.height < viewport_height {
        root.dimensions.content.height = viewport_height;
    }
    root
}

fn layout_node(
    dom: &DomTree,
    styles: &StyleMap,
    node: NodeId,
    space: ConstraintSpace,
    origin_x: f32,
    origin_y: f32,
) -> Option<LayoutBox> {
    let style = styles.get(&node).cloned().unwrap_or_default();
    if style.display == Display::None || style.transform_offscreen {
        return None;
    }

    match &dom.get(node).data {
        NodeData::Text(raw) => {
            let (lines, widest, total_h) = wrap_text(
                raw,
                space.available_width,
                &style,
                space.shrink_to_fit,
                if space.shrink_to_fit {
                    0.0
                } else {
                    space.available_width
                },
                origin_x,
                origin_y,
                false,
            );
            if lines.is_empty() {
                return None;
            }
            Some(LayoutBox {
                node,
                kind: BoxKind::Text,
                dimensions: BoxDimensions {
                    content: Rect {
                        x: origin_x,
                        y: origin_y,
                        width: widest,
                        height: total_h,
                    },
                    ..Default::default()
                },
                style,
                lines,
                children: Vec::new(),
            })
        }
        NodeData::Element(el) if el.tag == "img" => {
            let src = el.attr("src").unwrap_or("").to_string();
            let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
            let w = style
                .width
                .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
                .unwrap_or(24.0);
            let h = style
                .height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
                .unwrap_or(24.0);
            if left_auto && right_auto {
                let rem = (space.available_width - w).max(0.0);
                margin.left = rem * 0.5;
                margin.right = rem * 0.5;
            }
            let cx = origin_x + margin.left + style.border_width.left + style.padding.left;
            let cy = origin_y + margin.top + style.border_width.top + style.padding.top;
            Some(LayoutBox {
                node,
                kind: BoxKind::Image(src),
                dimensions: BoxDimensions {
                    content: Rect {
                        x: cx,
                        y: cy,
                        width: w,
                        height: h,
                    },
                    padding: style.padding,
                    border: style.border_width,
                    margin,
                },
                style,
                lines: Vec::new(),
                children: Vec::new(),
            })
        }
        NodeData::Element(el) if el.tag == "svg" => {
            let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
            let w = style
                .width
                .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
                .unwrap_or(28.0);
            let h = style
                .height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
                .unwrap_or(28.0);
            if left_auto && right_auto {
                let rem = (space.available_width - w).max(0.0);
                margin.left = rem * 0.5;
                margin.right = rem * 0.5;
            }
            let cx = origin_x + margin.left + style.border_width.left + style.padding.left;
            let cy = origin_y + margin.top + style.border_width.top + style.padding.top;
            Some(LayoutBox {
                node,
                kind: BoxKind::Svg,
                dimensions: BoxDimensions {
                    content: Rect {
                        x: cx,
                        y: cy,
                        width: w,
                        height: h,
                    },
                    padding: style.padding,
                    border: style.border_width,
                    margin,
                },
                style,
                lines: Vec::new(),
                children: Vec::new(),
            })
        }
        NodeData::Element(el) if el.tag == "input" => {
            let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
            let content_w = compute_block_width(&style, space, &mut margin, left_auto, right_auto);
            let explicit_h = style
                .height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
                .unwrap_or(32.0);
            let content_h = if style.box_sizing == BoxSizing::BorderBox {
                (explicit_h - style.padding.vertical() - style.border_width.vertical()).max(16.0)
            } else {
                explicit_h
            };
            let cx = origin_x + margin.left + style.border_width.left + style.padding.left;
            let cy = origin_y + margin.top + style.border_width.top + style.padding.top;

            let value = el.attr("value").unwrap_or("");
            let placeholder = el.attr("placeholder").unwrap_or("");
            let (shown, is_placeholder) = if !value.is_empty() {
                (value, false)
            } else {
                (placeholder, true)
            };

            let text_y = cy + ((content_h - style.font_size) * 0.5).max(0.0);
            let lines = if shown.is_empty() {
                Vec::new()
            } else {
                vec![TextLine {
                    x: cx,
                    y: text_y,
                    width: measure_text_width(shown, style.font_size),
                    height: style.font_size,
                    text: shown.to_string(),
                    is_placeholder,
                }]
            };

            Some(LayoutBox {
                node,
                kind: BoxKind::Input,
                dimensions: BoxDimensions {
                    content: Rect {
                        x: cx,
                        y: cy,
                        width: content_w,
                        height: content_h,
                    },
                    padding: style.padding,
                    border: style.border_width,
                    margin,
                },
                style,
                lines,
                children: Vec::new(),
            })
        }
        NodeData::Document | NodeData::Element(_) => match style.display {
            Display::Flex => Some(layout_flex(dom, styles, node, style, space, origin_x, origin_y)),
            Display::Grid => Some(layout_grid(dom, styles, node, style, space, origin_x, origin_y)),
            Display::Block | Display::InlineBlock | Display::Inline => {
                Some(layout_block(dom, styles, node, style, space, origin_x, origin_y))
            }
            Display::None => None,
        },
    }
}

fn compute_block_width(
    style: &ComputedStyle,
    space: ConstraintSpace,
    margins: &mut EdgeSizes,
    left_auto: bool,
    right_auto: bool,
) -> f32 {
    let horiz_chrome = style.padding.horizontal() + style.border_width.horizontal();
    let explicit_w = style
        .width
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height);

    let mut content_w = if let Some(w) = explicit_w {
        if style.box_sizing == BoxSizing::BorderBox {
            (w - horiz_chrome).max(0.0)
        } else {
            w.max(0.0)
        }
    } else {
        (space.available_width - horiz_chrome - margins.horizontal()).max(0.0)
    };

    if let Some(max_w) = style
        .max_width
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
    {
        if content_w > max_w {
            content_w = max_w;
        }
    }
    if let Some(min_w) = style
        .min_width
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
    {
        if content_w < min_w {
            content_w = min_w;
        }
    }

    let used = content_w + horiz_chrome;
    let remaining = (space.available_width - used).max(0.0);
    if left_auto && right_auto {
        margins.left = remaining * 0.5;
        margins.right = remaining * 0.5;
    } else if left_auto {
        margins.left = (remaining - margins.right).max(0.0);
    } else if right_auto {
        margins.right = (remaining - margins.left).max(0.0);
    }

    content_w
}

fn layout_positioned_child(
    dom: &DomTree,
    styles: &StyleMap,
    child_id: NodeId,
    containing_block: Rect,
    vp_w: f32,
    vp_h: f32,
) -> Option<LayoutBox> {
    let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
    if cstyle.display == Display::None || cstyle.transform_offscreen {
        return None;
    }

    let cb = if cstyle.position == Position::Fixed {
        Rect {
            x: 0.0,
            y: 0.0,
            width: vp_w,
            height: vp_h,
        }
    } else {
        containing_block
    };

    let left_px = cstyle.left.to_px(cb.width, cstyle.font_size, vp_w, vp_h);
    let right_px = cstyle.right.to_px(cb.width, cstyle.font_size, vp_w, vp_h);
    let top_px = cstyle.top.to_px(cb.height, cstyle.font_size, vp_w, vp_h);
    let bottom_px = cstyle.bottom.to_px(cb.height, cstyle.font_size, vp_w, vp_h);

    let avail_w = if let (Some(l), Some(r)) = (left_px, right_px) {
        (cb.width - l - r).max(0.0)
    } else {
        cb.width
    };
    let avail_h = if let (Some(t), Some(b)) = (top_px, bottom_px) {
        (cb.height - t - b).max(0.0)
    } else {
        cb.height
    };

    let shrink_w = matches!(cstyle.width, Length::Auto) && !(left_px.is_some() && right_px.is_some());
    let child_space = ConstraintSpace {
        available_width: avail_w,
        available_height: avail_h,
        viewport_width: vp_w,
        viewport_height: vp_h,
        abs_containing_block: cb,
        shrink_to_fit: shrink_w,
    };

    let mut b = layout_node(dom, styles, child_id, child_space, 0.0, 0.0)?;

    // If both top and bottom are specified and height is auto, stretch content height to fill.
    if top_px.is_some() && bottom_px.is_some() && matches!(cstyle.height, Length::Auto) {
        let chrome_v = b.dimensions.padding.vertical() + b.dimensions.border.vertical();
        let target_h = (avail_h - chrome_v).max(b.dimensions.content.height);
        b.dimensions.content.height = target_h;
    }

    let bbox = b.dimensions.border_box();

    let target_x = if let (Some(l), Some(r)) = (left_px, right_px) {
        if matches!(cstyle.margin.left, Length::Auto) && matches!(cstyle.margin.right, Length::Auto) {
            cb.x + l + ((cb.width - l - r - bbox.width) * 0.5).max(0.0)
        } else {
            cb.x + l + b.dimensions.margin.left
        }
    } else if let Some(l) = left_px {
        let ml = if matches!(cstyle.margin.left, Length::Auto) { 0.0 } else { b.dimensions.margin.left };
        cb.x + l + ml
    } else if let Some(r) = right_px {
        let mr = if matches!(cstyle.margin.right, Length::Auto) { 0.0 } else { b.dimensions.margin.right };
        cb.x + cb.width - r - bbox.width - mr
    } else {
        cb.x + b.dimensions.margin.left
    };

    let target_y = if let (Some(t), Some(bot)) = (top_px, bottom_px) {
        if matches!(cstyle.margin.top, Length::Auto) && matches!(cstyle.margin.bottom, Length::Auto) {
            cb.y + t + ((cb.height - t - bot - bbox.height) * 0.5).max(0.0)
        } else {
            cb.y + t + b.dimensions.margin.top
        }
    } else if let Some(t) = top_px {
        cb.y + t + b.dimensions.margin.top
    } else if let Some(bot) = bottom_px {
        cb.y + cb.height - bot - bbox.height - b.dimensions.margin.bottom
    } else {
        cb.y + b.dimensions.margin.top
    };

    let dx = target_x - bbox.x;
    let dy = target_y - bbox.y;
    translate_subtree(&mut b, dx, dy);
    Some(b)
}

fn layout_block(
    dom: &DomTree,
    styles: &StyleMap,
    node: NodeId,
    style: ComputedStyle,
    space: ConstraintSpace,
    origin_x: f32,
    origin_y: f32,
) -> LayoutBox {
    let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
    let padding = style.padding;
    let border = style.border_width;

    let explicit_w = style
        .width
        .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height);
    let content_w = compute_block_width(&style, space, &mut margin, left_auto, right_auto);

    let mut content_x = origin_x + margin.left + border.left + padding.left;
    let mut content_y = origin_y + margin.top + border.top + padding.top;

    if style.position == Position::Relative {
        if let Some(dx) = style
            .left
            .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
        {
            content_x += dx;
        }
        if let Some(dy) = style
            .top
            .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
        {
            content_y += dy;
        }
    }

    let mut cursor_y = content_y;
    let mut children = Vec::new();
    let mut deferred_positioned: Vec<NodeId> = Vec::new();
    let mut max_child_w = 0.0f32;

    // Compute an initial containing block for positioned descendants if this element is positioned.
    let explicit_h_for_cb = style
        .height
        .to_px(
            space.available_height,
            style.font_size,
            space.viewport_width,
            space.viewport_height,
        )
        .map(|h| {
            if style.box_sizing == BoxSizing::BorderBox {
                (h - padding.vertical() - border.vertical()).max(0.0)
            } else {
                h
            }
        });
    let est_pad_box = Rect {
        x: content_x - padding.left,
        y: content_y - padding.top,
        width: content_w + padding.horizontal(),
        height: explicit_h_for_cb.unwrap_or(space.available_height) + padding.vertical(),
    };
    let child_abs_cb = if style.position != Position::Static {
        est_pad_box
    } else {
        space.abs_containing_block
    };

    let child_space = ConstraintSpace {
        available_width: content_w,
        available_height: space.available_height,
        viewport_width: space.viewport_width,
        viewport_height: space.viewport_height,
        abs_containing_block: child_abs_cb,
        shrink_to_fit: space.shrink_to_fit && explicit_w.is_none(),
    };

    for &child_id in &dom.get(node).children {
        let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
        if cstyle.display == Display::None || cstyle.transform_offscreen {
            continue;
        }
        if matches!(cstyle.position, Position::Absolute | Position::Fixed) {
            deferred_positioned.push(child_id);
            continue;
        }

        if let Some(mut child_box) =
            layout_node(dom, styles, child_id, child_space, content_x, cursor_y)
        {
            if cstyle.float_right {
                let mbox = child_box.dimensions.margin_box();
                let target_x = content_x + (content_w - mbox.width).max(0.0);
                translate_subtree(&mut child_box, target_x - mbox.x, 0.0);
                children.push(child_box);
                continue;
            }
            let mbox = child_box.dimensions.margin_box();
            cursor_y += mbox.height;
            if mbox.width > max_child_w {
                max_child_w = mbox.width;
            }
            children.push(child_box);
        }
    }

    let final_w = if space.shrink_to_fit && explicit_w.is_none() {
        let min_w = style
            .min_width
            .to_px(space.available_width, style.font_size, space.viewport_width, space.viewport_height)
            .unwrap_or(0.0);
        max_child_w.max(min_w).min(content_w)
    } else {
        content_w
    };

    let auto_h = (cursor_y - content_y).max(0.0);
    let mut final_h = style
        .height
        .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
        .map(|h| {
            if style.box_sizing == BoxSizing::BorderBox {
                (h - padding.vertical() - border.vertical()).max(0.0)
            } else {
                h
            }
        })
        .unwrap_or(auto_h);
    if let Some(min_h) = style
        .min_height
        .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
    {
        if final_h < min_h {
            final_h = min_h;
        }
    }

    // Center single-line content vertically inside explicit-height buttons (e.g. .visit, .navbtn).
    let is_button = dom
        .element(node)
        .map(|e| e.tag == "button")
        .unwrap_or(false);
    if is_button && final_h > auto_h + 1.0 && !children.is_empty() {
        let dy = (final_h - auto_h) * 0.5;
        for ch in &mut children {
            translate_subtree(ch, 0.0, dy);
        }
    }

    let pad_box = Rect {
        x: content_x - padding.left,
        y: content_y - padding.top,
        width: final_w + padding.horizontal(),
        height: final_h + padding.vertical(),
    };
    let abs_cb = if style.position != Position::Static {
        pad_box
    } else {
        space.abs_containing_block
    };

    // Layout absolute and fixed positioned children against their real CSS containing block.
    for pos_child_id in deferred_positioned {
        if let Some(pos_box) = layout_positioned_child(
            dom,
            styles,
            pos_child_id,
            abs_cb,
            space.viewport_width,
            space.viewport_height,
        ) {
            children.push(pos_box);
        }
    }

    let kind = match style.display {
        Display::Inline => BoxKind::Inline,
        Display::InlineBlock => BoxKind::InlineBlock,
        _ => BoxKind::Block,
    };

    LayoutBox {
        node,
        kind,
        dimensions: BoxDimensions {
            content: Rect {
                x: content_x,
                y: content_y,
                width: final_w,
                height: final_h,
            },
            padding,
            border,
            margin,
        },
        style,
        lines: Vec::new(),
        children,
    }
}

fn layout_flex(
    dom: &DomTree,
    styles: &StyleMap,
    node: NodeId,
    style: ComputedStyle,
    space: ConstraintSpace,
    origin_x: f32,
    origin_y: f32,
) -> LayoutBox {
    let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
    let padding = style.padding;
    let border = style.border_width;
    let content_w = compute_block_width(&style, space, &mut margin, left_auto, right_auto);

    let content_x = origin_x + margin.left + border.left + padding.left;
    let content_y = origin_y + margin.top + border.top + padding.top;

    let mut visible_children = Vec::new();
    let mut deferred_positioned = Vec::new();
    for &child_id in &dom.get(node).children {
        let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
        if cstyle.display == Display::None || cstyle.transform_offscreen {
            continue;
        }
        if matches!(cstyle.position, Position::Absolute | Position::Fixed) {
            deferred_positioned.push(child_id);
            continue;
        }
        if let NodeData::Text(ref t) = dom.get(child_id).data {
            if t.trim().is_empty() {
                continue;
            }
        }
        visible_children.push(child_id);
    }

    let count = visible_children.len();
    let total_gap = if count > 1 {
        style.gap * (count - 1) as f32
    } else {
        0.0
    };

    let explicit_flex_h = style
        .height
        .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
        .map(|h| {
            if style.box_sizing == BoxSizing::BorderBox {
                (h - padding.vertical() - border.vertical()).max(0.0)
            } else {
                h
            }
        });
    let child_avail_h = explicit_flex_h.unwrap_or(space.available_height);

    let child_abs_cb = if style.position != Position::Static {
        Rect {
            x: content_x - padding.left,
            y: content_y - padding.top,
            width: content_w + padding.horizontal(),
            height: child_avail_h + padding.vertical(),
        }
    } else {
        space.abs_containing_block
    };

    let (mut items, final_w, container_h) = match style.flex_direction {
        FlexDirection::Row => {
            let mut total_grow = 0.0f32;
            let mut fixed_sum = 0.0f32;
            let mut base_boxes: Vec<Option<LayoutBox>> = Vec::with_capacity(count);

            for &child_id in &visible_children {
                let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
                if cstyle.flex_grow > 0.0 && matches!(cstyle.width, Length::Auto) {
                    total_grow += cstyle.flex_grow;
                    base_boxes.push(None);
                } else {
                    let item_space = ConstraintSpace {
                        available_width: (content_w - total_gap).max(0.0),
                        available_height: child_avail_h,
                        viewport_width: space.viewport_width,
                        viewport_height: space.viewport_height,
                        abs_containing_block: child_abs_cb,
                        shrink_to_fit: matches!(cstyle.width, Length::Auto),
                    };
                    let measured = layout_node(dom, styles, child_id, item_space, 0.0, 0.0);
                    if let Some(ref b) = measured {
                        fixed_sum += b.dimensions.margin_box().width;
                    }
                    base_boxes.push(measured);
                }
            }

            let remaining_main = (content_w - fixed_sum - total_gap).max(0.0);
            let mut items: Vec<LayoutBox> = Vec::with_capacity(count);

            for (idx, &child_id) in visible_children.iter().enumerate() {
                if let Some(existing) = base_boxes[idx].take() {
                    items.push(existing);
                } else {
                    let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
                    let share = if total_grow > 0.0 {
                        remaining_main * (cstyle.flex_grow / total_grow)
                    } else {
                        0.0
                    };
                    let item_space = ConstraintSpace {
                        available_width: share.max(0.0),
                        available_height: child_avail_h,
                        viewport_width: space.viewport_width,
                        viewport_height: space.viewport_height,
                        abs_containing_block: child_abs_cb,
                        shrink_to_fit: false,
                    };
                    if let Some(b) = layout_node(dom, styles, child_id, item_space, 0.0, 0.0) {
                        items.push(b);
                    }
                }
            }

            let used_main: f32 = items
                .iter()
                .map(|b| b.dimensions.margin_box().width)
                .sum::<f32>()
                + if items.len() > 1 {
                    style.gap * (items.len() - 1) as f32
                } else {
                    0.0
                };
            let resolved_w = if space.shrink_to_fit && matches!(style.width, Length::Auto) {
                used_main.min(content_w)
            } else {
                content_w
            };
            let free_main = (resolved_w - used_main).max(0.0);

            let (mut cursor_x, extra_between) = match style.justify_content {
                JustifyContent::FlexStart => (content_x, 0.0),
                JustifyContent::Center => (content_x + free_main * 0.5, 0.0),
                JustifyContent::FlexEnd => (content_x + free_main, 0.0),
                JustifyContent::SpaceBetween => {
                    if items.len() > 1 {
                        (content_x, free_main / (items.len() - 1) as f32)
                    } else {
                        (content_x, 0.0)
                    }
                }
                JustifyContent::SpaceAround => {
                    if !items.is_empty() {
                        let pad = free_main / (items.len() as f32 * 2.0);
                        (content_x + pad, pad * 2.0)
                    } else {
                        (content_x, 0.0)
                    }
                }
            };

            let max_cross = items
                .iter()
                .map(|b| b.dimensions.margin_box().height)
                .fold(0.0f32, f32::max);
            let explicit_h = style
                .height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
                .map(|h| {
                    if style.box_sizing == BoxSizing::BorderBox {
                        (h - padding.vertical() - border.vertical()).max(0.0)
                    } else {
                        h
                    }
                });
            let mut container_h = explicit_h.unwrap_or(max_cross);
            if let Some(min_h) = style
                .min_height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
            {
                if container_h < min_h {
                    container_h = min_h;
                }
            }

            for item in &mut items {
                let mbox = item.dimensions.margin_box();
                let target_y = match style.align_items {
                    AlignItems::Stretch => {
                        let old_h = item.dimensions.content.height;
                        let target_content_h = (container_h
                            - item.dimensions.margin.vertical()
                            - item.dimensions.border.vertical()
                            - item.dimensions.padding.vertical())
                        .max(old_h);
                        item.dimensions.content.height = target_content_h;
                        // Re-center children vertically inside stretched buttons (e.g. .navbtn).
                        if target_content_h > old_h + 1.0 && !item.children.is_empty() {
                            let dy = (target_content_h - old_h) * 0.5;
                            for ch in &mut item.children {
                                translate_subtree(ch, 0.0, dy);
                            }
                        }
                        content_y
                    }
                    AlignItems::FlexStart => content_y,
                    AlignItems::Center => content_y + ((container_h - mbox.height) * 0.5).max(0.0),
                    AlignItems::FlexEnd => content_y + (container_h - mbox.height).max(0.0),
                };

                let dx = cursor_x - mbox.x;
                let dy = target_y - mbox.y;
                translate_subtree(item, dx, dy);
                cursor_x += mbox.width + style.gap + extra_between;
            }

            (items, resolved_w, container_h)
        }
        FlexDirection::Column => {
            let mut items: Vec<LayoutBox> = Vec::with_capacity(count);
            for &child_id in &visible_children {
                let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
                let shrink = !matches!(style.align_items, AlignItems::Stretch)
                    && matches!(cstyle.width, Length::Auto);
                let item_space = ConstraintSpace {
                    available_width: content_w,
                    available_height: space.available_height,
                    viewport_width: space.viewport_width,
                    viewport_height: space.viewport_height,
                    abs_containing_block: child_abs_cb,
                    shrink_to_fit: shrink,
                };
                if let Some(b) = layout_node(dom, styles, child_id, item_space, 0.0, 0.0) {
                    items.push(b);
                }
            }

            let used_main: f32 = items
                .iter()
                .map(|b| b.dimensions.margin_box().height)
                .sum::<f32>()
                + if items.len() > 1 {
                    style.gap * (items.len() - 1) as f32
                } else {
                    0.0
                };
            let explicit_h = style
                .height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
                .map(|h| {
                    if style.box_sizing == BoxSizing::BorderBox {
                        (h - padding.vertical() - border.vertical()).max(0.0)
                    } else {
                        h
                    }
                });
            let mut container_h = explicit_h.unwrap_or(used_main);
            if let Some(min_h) = style
                .min_height
                .to_px(space.available_height, style.font_size, space.viewport_width, space.viewport_height)
            {
                if container_h < min_h {
                    container_h = min_h;
                }
            }

            let free_main = (container_h - used_main).max(0.0);
            let (mut cursor_y, extra_between) = match style.justify_content {
                JustifyContent::FlexStart => (content_y, 0.0),
                JustifyContent::Center => (content_y + free_main * 0.5, 0.0),
                JustifyContent::FlexEnd => (content_y + free_main, 0.0),
                JustifyContent::SpaceBetween => {
                    if items.len() > 1 {
                        (content_y, free_main / (items.len() - 1) as f32)
                    } else {
                        (content_y, 0.0)
                    }
                }
                JustifyContent::SpaceAround => {
                    if !items.is_empty() {
                        let pad = free_main / (items.len() as f32 * 2.0);
                        (content_y + pad, pad * 2.0)
                    } else {
                        (content_y, 0.0)
                    }
                }
            };

            for item in &mut items {
                let mbox = item.dimensions.margin_box();
                let target_x = match style.align_items {
                    AlignItems::Stretch | AlignItems::FlexStart => content_x,
                    AlignItems::Center => content_x + ((content_w - mbox.width) * 0.5).max(0.0),
                    AlignItems::FlexEnd => content_x + (content_w - mbox.width).max(0.0),
                };

                let dx = target_x - mbox.x;
                let dy = cursor_y - mbox.y;
                translate_subtree(item, dx, dy);
                cursor_y += mbox.height + style.gap + extra_between;
            }

            (items, content_w, container_h)
        }
    };

    let pad_box = Rect {
        x: content_x - padding.left,
        y: content_y - padding.top,
        width: final_w + padding.horizontal(),
        height: container_h + padding.vertical(),
    };
    let abs_cb = if style.position != Position::Static {
        pad_box
    } else {
        space.abs_containing_block
    };
    for pos_child_id in deferred_positioned {
        if let Some(pos_box) = layout_positioned_child(
            dom,
            styles,
            pos_child_id,
            abs_cb,
            space.viewport_width,
            space.viewport_height,
        ) {
            items.push(pos_box);
        }
    }

    LayoutBox {
        node,
        kind: BoxKind::Flex,
        dimensions: BoxDimensions {
            content: Rect {
                x: content_x,
                y: content_y,
                width: final_w,
                height: container_h,
            },
            padding,
            border,
            margin,
        },
        style,
        lines: Vec::new(),
        children: items,
    }
}

fn layout_grid(
    dom: &DomTree,
    styles: &StyleMap,
    node: NodeId,
    mut style: ComputedStyle,
    space: ConstraintSpace,
    origin_x: f32,
    origin_y: f32,
) -> LayoutBox {
    if style.grid_template_columns.is_empty() {
        style.flex_direction = FlexDirection::Column;
        return layout_flex(dom, styles, node, style, space, origin_x, origin_y);
    }

    let (mut margin, left_auto, right_auto) = resolve_margins(&style, space);
    let padding = style.padding;
    let border = style.border_width;
    let content_w = compute_block_width(&style, space, &mut margin, left_auto, right_auto);
    let content_x = origin_x + margin.left + border.left + padding.left;
    let content_y = origin_y + margin.top + border.top + padding.top;

    let cols = style.grid_template_columns.len();
    let total_col_gap = if cols > 1 {
        style.gap * (cols - 1) as f32
    } else {
        0.0
    };
    let mut fixed_px = 0.0f32;
    let mut total_fr = 0.0f32;
    for tr in &style.grid_template_columns {
        match tr {
            GridTrack::Px(v) => fixed_px += *v,
            GridTrack::Fr(f) => total_fr += *f,
            GridTrack::Auto => total_fr += 1.0,
        }
    }
    let free_w = (content_w - fixed_px - total_col_gap).max(0.0);
    let col_widths: Vec<f32> = style
        .grid_template_columns
        .iter()
        .map(|tr| match tr {
            GridTrack::Px(v) => *v,
            GridTrack::Fr(f) => {
                if total_fr > 0.0 {
                    free_w * (*f / total_fr)
                } else {
                    0.0
                }
            }
            GridTrack::Auto => {
                if total_fr > 0.0 {
                    free_w / total_fr
                } else {
                    0.0
                }
            }
        })
        .collect();

    let mut visible_children = Vec::new();
    for &child_id in &dom.get(node).children {
        let cstyle = styles.get(&child_id).cloned().unwrap_or_default();
        if cstyle.display == Display::None || cstyle.transform_offscreen {
            continue;
        }
        if let NodeData::Text(ref t) = dom.get(child_id).data {
            if t.trim().is_empty() {
                continue;
            }
        }
        visible_children.push(child_id);
    }

    let mut children = Vec::new();
    let mut cursor_y = content_y;
    for row_chunk in visible_children.chunks(cols) {
        let mut row_x = content_x;
        let mut row_h = 0.0f32;
        for (col_idx, &child_id) in row_chunk.iter().enumerate() {
            let cw = col_widths[col_idx];
            let cell_space = ConstraintSpace {
                available_width: cw,
                available_height: space.available_height,
                viewport_width: space.viewport_width,
                viewport_height: space.viewport_height,
                abs_containing_block: space.abs_containing_block,
                shrink_to_fit: false,
            };
            if let Some(b) = layout_node(dom, styles, child_id, cell_space, row_x, cursor_y) {
                let mh = b.dimensions.margin_box().height;
                if mh > row_h {
                    row_h = mh;
                }
                children.push(b);
            }
            row_x += cw + style.gap;
        }
        cursor_y += row_h + style.gap;
    }

    let auto_h = if visible_children.is_empty() {
        0.0
    } else {
        (cursor_y - content_y - style.gap).max(0.0)
    };
    let final_h = style
        .height
        .to_px(
            space.available_height,
            style.font_size,
            space.viewport_width,
            space.viewport_height,
        )
        .unwrap_or(auto_h);

    LayoutBox {
        node,
        kind: BoxKind::Flex,
        dimensions: BoxDimensions {
            content: Rect {
                x: content_x,
                y: content_y,
                width: content_w,
                height: final_h,
            },
            padding,
            border,
            margin,
        },
        style,
        lines: Vec::new(),
        children,
    }
}

/// Finds the deepest visible DOM `NodeId` whose border box contains `(x, y)`.
pub fn hit_test(root: &LayoutBox, x: f32, y: f32) -> Option<NodeId> {
    if root.style.visibility == Visibility::Hidden || root.style.opacity <= 0.01 {
        return None;
    }
    for child in root.children.iter().rev() {
        if let Some(hit) = hit_test(child, x, y) {
            return Some(hit);
        }
    }
    if root.dimensions.border_box().contains(x, y) {
        Some(root.node)
    } else {
        None
    }
}
