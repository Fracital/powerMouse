use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};

use crate::css::{
    parse_color, BackgroundRepeat, BackgroundSize, BoxShadow, Color, EdgeSizes, FontFamily,
    FontWeight, LinearGradient, ObjectFit, Position, Visibility,
};
use crate::dom::{parse_html, DomTree, NodeData, NodeId};
use crate::font::global_fonts;
use crate::layout::{BoxKind, LayoutBox, ListMarker, Rect};
use crate::net::{decode_base64, fetch_bytes, is_http_url, resolve_url};

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

#[derive(Debug, Default)]
pub struct AssetCache {
    pub web_root: Option<PathBuf>,
    pub base_url: Option<String>,
    images: HashMap<String, Option<DecodedImage>>,
    svgs: HashMap<String, Option<DomTree>>,
}

impl AssetCache {
    pub fn new(web_root: Option<PathBuf>) -> Self {
        Self {
            web_root,
            base_url: None,
            images: HashMap::new(),
            svgs: HashMap::new(),
        }
    }

    pub fn set_base_url(&mut self, url: Option<String>) {
        self.base_url = url;
    }

    fn resolve_remote_url(&self, src: &str) -> Option<String> {
        if is_http_url(src) {
            return Some(src.to_string());
        }
        if let Some(ref base) = self.base_url {
            if is_http_url(base) {
                return Some(resolve_url(base, src));
            }
        }
        None
    }

    pub fn resolve_path(&self, src: &str) -> Option<PathBuf> {
        if let Some(file_path) = src.strip_prefix("file://") {
            let p = PathBuf::from(file_path);
            if p.is_file() {
                return Some(p);
            }
        }
        let root = self.web_root.as_ref()?;
        let trimmed = src.split('?').next().unwrap_or(src);
        let rel = trimmed.trim_start_matches('/');
        let path = root.join(rel);
        if path.is_file() {
            Some(path)
        } else {
            None
        }
    }

    pub fn load_image(&mut self, src: &str) -> Option<&DecodedImage> {
        let cache_key = self
            .resolve_remote_url(src)
            .unwrap_or_else(|| src.to_string());
        if !self.images.contains_key(&cache_key) {
            let decoded = if let Some(bytes) = decode_data_image_uri(src) {
                decode_image_bytes(&bytes).ok()
            } else if let Some(path) = self.resolve_path(src) {
                fs::read(&path)
                    .ok()
                    .and_then(|bytes| decode_image_bytes(&bytes).ok())
            } else if is_http_url(&cache_key) {
                fetch_bytes(&cache_key)
                    .ok()
                    .and_then(|res| decode_image_bytes(&res.body).ok())
            } else {
                None
            };
            self.images.insert(cache_key.clone(), decoded);
        }
        self.images.get(&cache_key).and_then(|o| o.as_ref())
    }

    pub fn load_png(&mut self, src: &str) -> Option<&DecodedImage> {
        self.load_image(src)
    }

    pub fn load_svg(&mut self, src: &str) -> Option<&DomTree> {
        let cache_key = self
            .resolve_remote_url(src)
            .unwrap_or_else(|| src.to_string());
        if !self.svgs.contains_key(&cache_key) {
            let parsed = if let Some(data_svg) = decode_data_svg_uri(src) {
                Some(parse_html(&data_svg))
            } else if let Some(path) = self.resolve_path(src) {
                fs::read_to_string(path).ok().map(|text| parse_html(&text))
            } else if is_http_url(&cache_key) {
                fetch_bytes(&cache_key)
                    .ok()
                    .map(|res| parse_html(&String::from_utf8_lossy(&res.body)))
            } else {
                None
            };
            self.svgs.insert(cache_key.clone(), parsed);
        }
        self.svgs.get(&cache_key).and_then(|o| o.as_ref())
    }
}

fn decode_data_image_uri(src: &str) -> Option<Vec<u8>> {
    let lower = src.to_ascii_lowercase();
    if !lower.starts_with("data:image/") || lower.starts_with("data:image/svg+xml") {
        return None;
    }
    let comma = src.find(',')?;
    let header = &lower[..comma];
    let payload = &src[comma + 1..];
    if header.contains(";base64") {
        decode_base64(payload)
    } else {
        Some(percent_decode(payload).into_bytes())
    }
}

/// Decodes PNG, JPEG, WebP, or GIF bytes into an RGBA8 `DecodedImage`.
pub fn decode_image_bytes(bytes: &[u8]) -> io::Result<DecodedImage> {
    let dyn_img = image::load_from_memory(bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let rgba = dyn_img.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(DecodedImage {
        width,
        height,
        pixels: rgba.into_raw(),
    })
}

fn decode_data_svg_uri(src: &str) -> Option<String> {
    let lower = src.to_ascii_lowercase();
    if !lower.starts_with("data:image/svg+xml") {
        return None;
    }
    let comma = src.find(',')?;
    let payload = &src[comma + 1..];
    Some(percent_decode(payload))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn decode_png_file(path: &Path) -> io::Result<DecodedImage> {
    let file = File::open(path)?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let bytes = &buf[..info.buffer_size()];
    let count = (info.width as usize) * (info.height as usize);
    let mut rgba = Vec::with_capacity(count * 4);

    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(bytes),
        png::ColorType::Rgb => {
            for px in bytes.chunks_exact(3) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for px in bytes.chunks_exact(2) {
                rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
        }
        png::ColorType::Grayscale | png::ColorType::Indexed => {
            for &g in bytes {
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
        }
    }

    Ok(DecodedImage {
        width: info.width,
        height: info.height,
        pixels: rgba,
    })
}

#[derive(Debug, Clone)]
pub enum DisplayCommand {
    BoxShadow {
        rect: Rect,
        shadow: BoxShadow,
        border_radius: f32,
    },
    SolidRect {
        rect: Rect,
        color: Color,
        border_radius: f32,
    },
    GradientRect {
        rect: Rect,
        gradient: LinearGradient,
        border_radius: f32,
    },
    TiledImage {
        rect: Rect,
        src: String,
        border_radius: f32,
        background_size: BackgroundSize,
        background_repeat: BackgroundRepeat,
    },
    Image {
        rect: Rect,
        src: String,
        current_color: Color,
        object_fit: ObjectFit,
        border_radius: f32,
    },
    ListMarker {
        marker: ListMarker,
        color: Color,
        font_size: f32,
        bold: bool,
        monospace: bool,
    },
    MaskedSvg {
        rect: Rect,
        src: String,
        color: Color,
    },
    InlineSvg {
        rect: Rect,
        node: NodeId,
        current_color: Color,
    },
    Checkbox {
        rect: Rect,
        checked: bool,
        accent: Color,
        border: Color,
    },
    Radio {
        rect: Rect,
        checked: bool,
        accent: Color,
        border: Color,
    },
    Border {
        rect: Rect,
        widths: EdgeSizes,
        top_color: Color,
        right_color: Color,
        bottom_color: Color,
        left_color: Color,
        border_radius: f32,
    },
    Text {
        x: f32,
        y: f32,
        text: String,
        color: Color,
        font_size: f32,
        bold: bool,
        monospace: bool,
        letter_spacing: f32,
        underline: bool,
    },
    PushClip(Rect),
    PopClip,
}

#[derive(Debug, Clone, Default)]
pub struct DisplayList {
    pub commands: Vec<DisplayCommand>,
}

impl DisplayList {
    pub fn push(&mut self, cmd: DisplayCommand) {
        self.commands.push(cmd);
    }
}

fn apply_opacity(mut c: Color, opacity: f32) -> Color {
    if opacity < 0.999 {
        c.a = ((c.a as f32) * opacity.clamp(0.0, 1.0)).round() as u8;
    }
    c
}

fn creates_stacking_context(layout: &LayoutBox) -> bool {
    let pos = layout.style.position;
    if pos == Position::Fixed || pos == Position::Sticky {
        return true;
    }
    if pos != Position::Static && layout.style.z_index != 0 {
        return true;
    }
    if layout.style.opacity < 0.999 {
        return true;
    }
    false
}

fn effective_offset(layout: &LayoutBox, ox: f32, oy: f32) -> (f32, f32) {
    match layout.style.position {
        Position::Fixed => (0.0, 0.0),
        Position::Sticky => {
            let bbox = layout.dimensions.border_box();
            let mut eff_oy = oy;
            if let Some(stick_top) = layout.style.top.to_px(0.0, layout.style.font_size, 0.0, 0.0) {
                let screen_y = bbox.y + oy;
                if screen_y < stick_top {
                    let mut clamped = stick_top;
                    if let Some(bounds) = layout.sticky_bounds {
                        let max_screen_y = bounds.y + bounds.height + oy - bbox.height;
                        if clamped > max_screen_y {
                            clamped = max_screen_y.max(screen_y);
                        }
                    }
                    eff_oy = clamped - bbox.y;
                }
            }
            (ox, eff_oy)
        }
        _ => (ox, oy),
    }
}

struct DeferredLayer<'a> {
    z_index: i32,
    is_fixed: bool,
    order: usize,
    layout: &'a LayoutBox,
    ox: f32,
    oy: f32,
    opacity: f32,
    clips: Vec<Rect>,
}

pub fn build_display_list(layout: &LayoutBox, offset_x: f32, offset_y: f32) -> DisplayList {
    let mut list = DisplayList::default();
    render_stacking_context(&mut list, layout, offset_x, offset_y, 1.0);
    list
}

fn emit_box_self(
    list: &mut DisplayList,
    layout: &LayoutBox,
    eff_ox: f32,
    eff_oy: f32,
    eff_opacity: f32,
) {
    let mut border_box = layout.dimensions.border_box();
    border_box.x += eff_ox;
    border_box.y += eff_oy;

    let mut content_box = layout.dimensions.content;
    content_box.x += eff_ox;
    content_box.y += eff_oy;

    if border_box.width > 0.0 && border_box.height > 0.0 {
        if let Some(mut shadow) = layout.style.box_shadow {
            if !shadow.inset {
                shadow.color = apply_opacity(shadow.color, eff_opacity);
                list.push(DisplayCommand::BoxShadow {
                    rect: border_box,
                    shadow,
                    border_radius: layout.style.border_radius,
                });
            }
        }

        if let Some(ref mask_src) = layout.style.mask_image {
            let fill = apply_opacity(
                if layout.style.background_color.a > 0 {
                    layout.style.background_color
                } else {
                    layout.style.color
                },
                eff_opacity,
            );
            list.push(DisplayCommand::MaskedSvg {
                rect: border_box,
                src: mask_src.clone(),
                color: fill,
            });
        } else {
            if layout.style.background_color.a > 0 {
                list.push(DisplayCommand::SolidRect {
                    rect: border_box,
                    color: apply_opacity(layout.style.background_color, eff_opacity),
                    border_radius: layout.style.border_radius,
                });
            }
            if let Some(mut grad) = layout.style.background_gradient {
                grad.start = apply_opacity(grad.start, eff_opacity);
                grad.end = apply_opacity(grad.end, eff_opacity);
                list.push(DisplayCommand::GradientRect {
                    rect: border_box,
                    gradient: grad,
                    border_radius: layout.style.border_radius,
                });
            }
            if let Some(ref bg_img) = layout.style.background_image {
                list.push(DisplayCommand::TiledImage {
                    rect: border_box,
                    src: bg_img.clone(),
                    border_radius: layout.style.border_radius,
                    background_size: layout.style.background_size,
                    background_repeat: layout.style.background_repeat,
                });
            }
        }
    }

    let bw = layout.style.border_width;
    let tc = apply_opacity(
        layout.style.border_top_color.unwrap_or(layout.style.border_color),
        eff_opacity,
    );
    let rc = apply_opacity(
        layout
            .style
            .border_right_color
            .unwrap_or(layout.style.border_color),
        eff_opacity,
    );
    let bc = apply_opacity(
        layout
            .style
            .border_bottom_color
            .unwrap_or(layout.style.border_color),
        eff_opacity,
    );
    let lc = apply_opacity(
        layout
            .style
            .border_left_color
            .unwrap_or(layout.style.border_color),
        eff_opacity,
    );
    if (bw.top > 0.0 || bw.right > 0.0 || bw.bottom > 0.0 || bw.left > 0.0)
        && (tc.a > 0 || rc.a > 0 || bc.a > 0 || lc.a > 0)
    {
        list.push(DisplayCommand::Border {
            rect: border_box,
            widths: bw,
            top_color: tc,
            right_color: rc,
            bottom_color: bc,
            left_color: lc,
            border_radius: layout.style.border_radius,
        });
    }

    let bold = layout.style.font_weight == FontWeight::Bold;
    let monospace = layout.style.font_family == FontFamily::Monospace;

    if let Some(ref marker) = layout.list_marker {
        let translated = match marker {
            ListMarker::Disc { x, y, radius } => ListMarker::Disc {
                x: x + eff_ox,
                y: y + eff_oy,
                radius: *radius,
            },
            ListMarker::Circle { x, y, radius } => ListMarker::Circle {
                x: x + eff_ox,
                y: y + eff_oy,
                radius: *radius,
            },
            ListMarker::Square { x, y, size } => ListMarker::Square {
                x: x + eff_ox,
                y: y + eff_oy,
                size: *size,
            },
            ListMarker::Decimal { x, y, text } => ListMarker::Decimal {
                x: x + eff_ox,
                y: y + eff_oy,
                text: text.clone(),
            },
        };
        list.push(DisplayCommand::ListMarker {
            marker: translated,
            color: apply_opacity(layout.style.color, eff_opacity),
            font_size: layout.style.font_size,
            bold,
            monospace,
        });
    }

    match &layout.kind {
        BoxKind::Image(src) if !src.is_empty() => {
            list.push(DisplayCommand::Image {
                rect: content_box,
                src: src.clone(),
                current_color: apply_opacity(layout.style.color, eff_opacity),
                object_fit: layout.style.object_fit,
                border_radius: layout.style.border_radius,
            });
        }
        BoxKind::Svg => {
            list.push(DisplayCommand::InlineSvg {
                rect: content_box,
                node: layout.node,
                current_color: apply_opacity(layout.style.color, eff_opacity),
            });
        }
        BoxKind::Checkbox { checked } => {
            let accent = apply_opacity(Color::rgb(76, 169, 251), eff_opacity);
            let border = apply_opacity(
                if layout.style.border_color.a > 0 {
                    layout.style.border_color
                } else {
                    Color::rgb(144, 144, 152)
                },
                eff_opacity,
            );
            list.push(DisplayCommand::Checkbox {
                rect: content_box,
                checked: *checked,
                accent,
                border,
            });
        }
        BoxKind::Radio { checked } => {
            let accent = apply_opacity(Color::rgb(76, 169, 251), eff_opacity);
            let border = apply_opacity(
                if layout.style.border_color.a > 0 {
                    layout.style.border_color
                } else {
                    Color::rgb(144, 144, 152)
                },
                eff_opacity,
            );
            list.push(DisplayCommand::Radio {
                rect: content_box,
                checked: *checked,
                accent,
                border,
            });
        }
        _ => {}
    }

    for line in &layout.lines {
        let base_col = if line.is_placeholder {
            Color::rgb(108, 117, 125)
        } else {
            layout.style.color
        };
        list.push(DisplayCommand::Text {
            x: line.x + eff_ox,
            y: line.y + eff_oy,
            text: line.text.clone(),
            color: apply_opacity(base_col, eff_opacity),
            font_size: layout.style.font_size,
            bold,
            monospace,
            letter_spacing: layout.style.letter_spacing,
            underline: layout.style.text_underline && !line.is_placeholder,
        });
    }

    // Draw a crisp caret at the end of text inside a focused <input> or <textarea>.
    if layout.kind == BoxKind::Input && layout.style.is_focused {
        let (caret_x, caret_y) = if let Some(line) = layout.lines.last() {
            if line.is_placeholder {
                let ch = (layout.style.font_size * 1.1).min(content_box.height.max(12.0));
                (content_box.x + 1.0, content_box.y + ((content_box.height - ch) * 0.5).max(0.0))
            } else {
                (line.x + eff_ox + line.width + 1.0, line.y + eff_oy)
            }
        } else {
            let ch = (layout.style.font_size * 1.1).min(content_box.height.max(12.0));
            (content_box.x + 1.0, content_box.y + ((content_box.height - ch) * 0.5).max(0.0))
        };
        let caret_h = (layout.style.font_size * 1.1).min(content_box.height.max(12.0));
        list.push(DisplayCommand::SolidRect {
            rect: Rect {
                x: caret_x,
                y: caret_y,
                width: 1.5,
                height: caret_h,
            },
            color: apply_opacity(layout.style.color, eff_opacity),
            border_radius: 0.0,
        });
    }
}

fn collect_stacking_layers<'a>(
    layout: &'a LayoutBox,
    ox: f32,
    oy: f32,
    opacity: f32,
    active_clips: &mut Vec<Rect>,
    order_counter: &mut usize,
    neg_layers: &mut Vec<DeferredLayer<'a>>,
    zero_pos_layers: &mut Vec<DeferredLayer<'a>>,
    pos_layers: &mut Vec<DeferredLayer<'a>>,
) {
    for child in &layout.children {
        let child_opacity = opacity * child.style.opacity;
        if child.style.visibility == Visibility::Hidden || child_opacity <= 0.01 {
            continue;
        }
        let is_sc = creates_stacking_context(child);
        let is_positioned = child.style.position != Position::Static;

        if is_sc {
            let ord = *order_counter;
            *order_counter += 1;
            let layer = DeferredLayer {
                z_index: child.style.z_index,
                is_fixed: child.style.position == Position::Fixed,
                order: ord,
                layout: child,
                ox,
                oy,
                opacity,
                clips: active_clips.clone(),
            };
            if child.style.z_index < 0 {
                neg_layers.push(layer);
            } else if child.style.z_index > 0 || child.style.position == Position::Fixed {
                pos_layers.push(layer);
            } else {
                zero_pos_layers.push(layer);
            }
        } else if is_positioned {
            let ord = *order_counter;
            *order_counter += 1;
            zero_pos_layers.push(DeferredLayer {
                z_index: 0,
                is_fixed: false,
                order: ord,
                layout: child,
                ox,
                oy,
                opacity,
                clips: active_clips.clone(),
            });
        } else {
            let (child_ox, child_oy) = effective_offset(child, ox, oy);
            let mut bbox = child.dimensions.border_box();
            bbox.x += child_ox;
            bbox.y += child_oy;
            let pushed = child.style.overflow_hidden && bbox.width > 0.0 && bbox.height > 0.0;
            if pushed {
                active_clips.push(bbox);
            }
            collect_stacking_layers(
                child,
                child_ox,
                child_oy,
                child_opacity,
                active_clips,
                order_counter,
                neg_layers,
                zero_pos_layers,
                pos_layers,
            );
            if pushed {
                active_clips.pop();
            }
        }
    }
}

fn render_normal_flow_children(
    list: &mut DisplayList,
    layout: &LayoutBox,
    ox: f32,
    oy: f32,
    opacity: f32,
) {
    for child in &layout.children {
        let child_opacity = opacity * child.style.opacity;
        if child.style.visibility == Visibility::Hidden || child_opacity <= 0.01 {
            continue;
        }
        if creates_stacking_context(child) || child.style.position != Position::Static {
            continue;
        }
        let (child_ox, child_oy) = effective_offset(child, ox, oy);
        let mut bbox = child.dimensions.border_box();
        bbox.x += child_ox;
        bbox.y += child_oy;

        emit_box_self(list, child, child_ox, child_oy, child_opacity);

        let pushed_clip = child.style.overflow_hidden && bbox.width > 0.0 && bbox.height > 0.0;
        if pushed_clip {
            list.push(DisplayCommand::PushClip(bbox));
        }
        render_normal_flow_children(list, child, child_ox, child_oy, child_opacity);
        if pushed_clip {
            list.push(DisplayCommand::PopClip);
        }
    }
}

fn render_stacking_context(
    list: &mut DisplayList,
    layout: &LayoutBox,
    ox: f32,
    oy: f32,
    inherited_opacity: f32,
) {
    let eff_opacity = inherited_opacity * layout.style.opacity;
    if layout.style.visibility == Visibility::Hidden || eff_opacity <= 0.01 {
        return;
    }

    let (eff_ox, eff_oy) = effective_offset(layout, ox, oy);
    let mut border_box = layout.dimensions.border_box();
    border_box.x += eff_ox;
    border_box.y += eff_oy;

    // 1. Background, borders, and own content of stacking context root.
    emit_box_self(list, layout, eff_ox, eff_oy, eff_opacity);

    let pushed_clip = layout.style.overflow_hidden && border_box.width > 0.0 && border_box.height > 0.0;
    if pushed_clip {
        list.push(DisplayCommand::PushClip(border_box));
    }

    let mut active_clips = Vec::new();
    let mut order_counter = 0usize;
    let mut neg_layers = Vec::new();
    let mut zero_pos_layers = Vec::new();
    let mut pos_layers = Vec::new();

    collect_stacking_layers(
        layout,
        eff_ox,
        eff_oy,
        eff_opacity,
        &mut active_clips,
        &mut order_counter,
        &mut neg_layers,
        &mut zero_pos_layers,
        &mut pos_layers,
    );

    // 2. Negative z-index stacking contexts.
    neg_layers.sort_by_key(|l| (l.z_index, l.order));
    for layer in neg_layers {
        for clip in &layer.clips {
            list.push(DisplayCommand::PushClip(*clip));
        }
        render_stacking_context(list, layer.layout, layer.ox, layer.oy, layer.opacity);
        for _ in &layer.clips {
            list.push(DisplayCommand::PopClip);
        }
    }

    // 3. Normal-flow non-positioned descendants in tree order.
    render_normal_flow_children(list, layout, eff_ox, eff_oy, eff_opacity);

    // 4. Positioned descendants with z-index 0 / auto.
    for layer in zero_pos_layers {
        for clip in &layer.clips {
            list.push(DisplayCommand::PushClip(*clip));
        }
        render_stacking_context(list, layer.layout, layer.ox, layer.oy, layer.opacity);
        for _ in &layer.clips {
            list.push(DisplayCommand::PopClip);
        }
    }

    // 5. Positive z-index stacking contexts (and fixed layers).
    pos_layers.sort_by_key(|l| (l.is_fixed, l.z_index, l.order));
    for layer in pos_layers {
        for clip in &layer.clips {
            list.push(DisplayCommand::PushClip(*clip));
        }
        render_stacking_context(list, layer.layout, layer.ox, layer.oy, layer.opacity);
        for _ in &layer.clips {
            list.push(DisplayCommand::PopClip);
        }
    }

    if pushed_clip {
        list.push(DisplayCommand::PopClip);
    }
}

/// Fast software RGBA8 framebuffer with SDF AA rounded rects, TrueType fonts, PNG/SVG assets, and shadows.
pub struct Canvas {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    clip_stack: Vec<Rect>,
}

impl Canvas {
    pub fn new(width: u32, height: u32, clear_color: Color) -> Self {
        let count = (width as usize) * (height as usize);
        let mut pixels = vec![0u8; count * 4];
        for px in pixels.chunks_exact_mut(4) {
            px[0] = clear_color.r;
            px[1] = clear_color.g;
            px[2] = clear_color.b;
            px[3] = clear_color.a;
        }
        Self {
            width,
            height,
            pixels,
            clip_stack: Vec::new(),
        }
    }

    pub fn push_clip(&mut self, rect: Rect) {
        let clipped = if let Some(&top) = self.clip_stack.last() {
            let x0 = top.x.max(rect.x);
            let y0 = top.y.max(rect.y);
            let x1 = (top.x + top.width).min(rect.x + rect.width);
            let y1 = (top.y + top.height).min(rect.y + rect.height);
            Rect {
                x: x0,
                y: y0,
                width: (x1 - x0).max(0.0),
                height: (y1 - y0).max(0.0),
            }
        } else {
            rect
        };
        self.clip_stack.push(clipped);
    }

    pub fn pop_clip(&mut self) {
        self.clip_stack.pop();
    }

    fn active_clip(&self) -> (i32, i32, i32, i32) {
        if let Some(c) = self.clip_stack.last() {
            let x0 = (c.x.floor() as i32).clamp(0, self.width as i32);
            let y0 = (c.y.floor() as i32).clamp(0, self.height as i32);
            let x1 = ((c.x + c.width).ceil() as i32).clamp(0, self.width as i32);
            let y1 = ((c.y + c.height).ceil() as i32).clamp(0, self.height as i32);
            (x0, y0, x1, y1)
        } else {
            (0, 0, self.width as i32, self.height as i32)
        }
    }

    #[inline]
    pub fn blend_pixel(&mut self, x: i32, y: i32, color: Color) {
        if x < 0 || y < 0 || x >= self.width as i32 || y >= self.height as i32 || color.a == 0 {
            return;
        }
        let idx = ((y as usize) * (self.width as usize) + (x as usize)) * 4;
        if color.a == 255 {
            self.pixels[idx] = color.r;
            self.pixels[idx + 1] = color.g;
            self.pixels[idx + 2] = color.b;
            self.pixels[idx + 3] = 255;
        } else {
            let sa = color.a as u32;
            let inv = 255 - sa;
            self.pixels[idx] = ((color.r as u32 * sa + self.pixels[idx] as u32 * inv) / 255) as u8;
            self.pixels[idx + 1] =
                ((color.g as u32 * sa + self.pixels[idx + 1] as u32 * inv) / 255) as u8;
            self.pixels[idx + 2] =
                ((color.b as u32 * sa + self.pixels[idx + 2] as u32 * inv) / 255) as u8;
            self.pixels[idx + 3] = 255;
        }
    }

    #[inline]
    fn blend_pixel_cov(&mut self, x: i32, y: i32, color: Color, cov: f32) {
        if cov <= 0.001 || color.a == 0 {
            return;
        }
        let a = ((color.a as f32) * cov.clamp(0.0, 1.0)).round() as u8;
        if a > 0 {
            self.blend_pixel(x, y, Color::rgba(color.r, color.g, color.b, a));
        }
    }

    pub fn paint_display_list(&mut self, list: &DisplayList) {
        let mut empty_assets = AssetCache::default();
        let empty_dom = DomTree::new();
        self.paint_display_list_with_assets(list, &empty_dom, &mut empty_assets);
    }

    pub fn paint_display_list_with_assets(
        &mut self,
        list: &DisplayList,
        dom: &DomTree,
        assets: &mut AssetCache,
    ) {
        for cmd in &list.commands {
            match cmd {
                DisplayCommand::BoxShadow {
                    rect,
                    shadow,
                    border_radius,
                } => self.draw_box_shadow(*rect, *shadow, *border_radius),
                DisplayCommand::SolidRect {
                    rect,
                    color,
                    border_radius,
                } => self.fill_rounded_rect(*rect, *color, *border_radius),
                DisplayCommand::GradientRect {
                    rect,
                    gradient,
                    border_radius,
                } => self.fill_gradient_rect(*rect, *gradient, *border_radius),
                DisplayCommand::TiledImage {
                    rect,
                    src,
                    border_radius,
                    background_size,
                    background_repeat,
                } => {
                    if let Some(img) = assets.load_image(src).cloned() {
                        self.paint_background_image(
                            *rect,
                            &img,
                            *border_radius,
                            *background_size,
                            *background_repeat,
                        );
                    }
                }
                DisplayCommand::Image {
                    rect,
                    src,
                    current_color,
                    object_fit,
                    border_radius,
                } => {
                    let lower = src.to_ascii_lowercase();
                    if lower.ends_with(".svg")
                        || lower.contains(".svg?")
                        || lower.starts_with("data:image/svg+xml")
                    {
                        if let Some(svg_dom) = assets.load_svg(src).cloned() {
                            if let Some(svg_node) =
                                svg_dom.find_first_tag(svg_dom.document(), "svg")
                            {
                                self.draw_svg(&svg_dom, svg_node, *rect, *current_color, None);
                            }
                        }
                    } else if let Some(img) = assets.load_image(src).cloned() {
                        self.blit_image_fit(*rect, &img, *object_fit, *border_radius);
                    }
                }
                DisplayCommand::ListMarker {
                    marker,
                    color,
                    font_size,
                    bold,
                    monospace,
                } => match marker {
                    ListMarker::Disc { x, y, radius } => {
                        self.fill_circle(*x, *y, *radius, *color);
                    }
                    ListMarker::Circle { x, y, radius } => {
                        self.stroke_circle(*x, *y, *radius, 1.25, *color);
                    }
                    ListMarker::Square { x, y, size } => {
                        self.fill_rounded_rect(
                            Rect {
                                x: *x,
                                y: *y,
                                width: *size,
                                height: *size,
                            },
                            *color,
                            0.0,
                        );
                    }
                    ListMarker::Decimal { x, y, text } => {
                        self.draw_text_styled(
                            *x,
                            *y,
                            text,
                            *color,
                            *font_size,
                            *bold,
                            *monospace,
                            0.0,
                            false,
                        );
                    }
                },
                DisplayCommand::MaskedSvg { rect, src, color } => {
                    if let Some(svg_dom) = assets.load_svg(src).cloned() {
                        if let Some(svg_node) = svg_dom.find_first_tag(svg_dom.document(), "svg") {
                            self.draw_svg(&svg_dom, svg_node, *rect, *color, Some(*color));
                        }
                    }
                }
                DisplayCommand::InlineSvg {
                    rect,
                    node,
                    current_color,
                } => {
                    self.draw_svg(dom, *node, *rect, *current_color, None);
                }
                DisplayCommand::Checkbox {
                    rect,
                    checked,
                    accent,
                    border,
                } => {
                    let radius = (rect.width.min(rect.height) * 0.2).clamp(2.0, 4.0);
                    if *checked {
                        self.fill_rounded_rect(*rect, *accent, radius);
                        let x0 = rect.x + rect.width * 0.22;
                        let y0 = rect.y + rect.height * 0.54;
                        let x1 = rect.x + rect.width * 0.44;
                        let y1 = rect.y + rect.height * 0.74;
                        let x2 = rect.x + rect.width * 0.78;
                        let y2 = rect.y + rect.height * 0.28;
                        let stroke = (rect.width.min(rect.height) * 0.09).clamp(1.0, 2.0);
                        self.draw_thick_line(x0, y0, x1, y1, stroke, Color::WHITE);
                        self.draw_thick_line(x1, y1, x2, y2, stroke, Color::WHITE);
                    } else {
                        self.fill_rounded_rect(*rect, Color::rgba(28, 28, 30, 235), radius);
                        self.draw_border(
                            *rect,
                            EdgeSizes {
                                top: 1.5,
                                right: 1.5,
                                bottom: 1.5,
                                left: 1.5,
                            },
                            *border,
                            *border,
                            *border,
                            *border,
                            radius,
                        );
                    }
                }
                DisplayCommand::Radio {
                    rect,
                    checked,
                    accent,
                    border,
                } => {
                    let cx = rect.x + rect.width * 0.5;
                    let cy = rect.y + rect.height * 0.5;
                    let r = (rect.width.min(rect.height) * 0.5).max(4.0);
                    self.fill_circle(cx, cy, r, Color::rgba(28, 28, 30, 235));
                    self.stroke_circle(
                        cx,
                        cy,
                        r - 0.75,
                        1.5,
                        if *checked { *accent } else { *border },
                    );
                    if *checked {
                        self.fill_circle(cx, cy, (r * 0.48).max(2.5), *accent);
                    }
                }
                DisplayCommand::Border {
                    rect,
                    widths,
                    top_color,
                    right_color,
                    bottom_color,
                    left_color,
                    border_radius,
                } => self.draw_border(
                    *rect,
                    *widths,
                    *top_color,
                    *right_color,
                    *bottom_color,
                    *left_color,
                    *border_radius,
                ),
                DisplayCommand::Text {
                    x,
                    y,
                    text,
                    color,
                    font_size,
                    bold,
                    monospace,
                    letter_spacing,
                    underline,
                } => self.draw_text_styled(
                    *x,
                    *y,
                    text,
                    *color,
                    *font_size,
                    *bold,
                    *monospace,
                    *letter_spacing,
                    *underline,
                ),
                DisplayCommand::PushClip(rect) => self.push_clip(*rect),
                DisplayCommand::PopClip => self.pop_clip(),
            }
        }
    }

    pub fn draw_box_shadow(&mut self, rect: Rect, shadow: BoxShadow, radius: f32) {
        if shadow.color.a == 0 {
            return;
        }
        let base = Rect {
            x: rect.x + shadow.offset_x - shadow.spread,
            y: rect.y + shadow.offset_y - shadow.spread,
            width: (rect.width + shadow.spread * 2.0).max(0.0),
            height: (rect.height + shadow.spread * 2.0).max(0.0),
        };
        let blur = shadow.blur.max(0.0);
        if blur <= 1.0 {
            self.fill_rounded_rect(base, shadow.color, radius);
            return;
        }

        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = ((base.x - blur).floor() as i32).max(cx0);
        let y0 = ((base.y - blur).floor() as i32).max(cy0);
        let x1 = ((base.x + base.width + blur).ceil() as i32).min(cx1);
        let y1 = ((base.y + base.height + blur).ceil() as i32).min(cy1);
        let r = radius.min(base.width * 0.5).min(base.height * 0.5).max(0.0);

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let dist = rounded_rect_sdf(px, py, base, r);
                if dist < blur {
                    let t = ((blur - dist) / blur).clamp(0.0, 1.0);
                    let cov = t * t * (3.0 - 2.0 * t);
                    self.blend_pixel_cov(x, y, shadow.color, cov);
                }
            }
        }
    }

    pub fn fill_rounded_rect(&mut self, rect: Rect, color: Color, radius: f32) {
        if color.a == 0 || rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = (rect.x.floor() as i32).max(cx0);
        let y0 = (rect.y.floor() as i32).max(cy0);
        let x1 = ((rect.x + rect.width).ceil() as i32).min(cx1);
        let y1 = ((rect.y + rect.height).ceil() as i32).min(cy1);
        if x0 >= x1 || y0 >= y1 {
            return;
        }

        let r = radius.min(rect.width * 0.5).min(rect.height * 0.5).max(0.0);
        if r <= 0.5 {
            for y in y0..y1 {
                for x in x0..x1 {
                    self.blend_pixel(x, y, color);
                }
            }
            return;
        }

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let dist = rounded_rect_sdf(px, py, rect, r);
                if dist < 0.5 {
                    let cov = (0.5 - dist).clamp(0.0, 1.0);
                    self.blend_pixel_cov(x, y, color, cov);
                }
            }
        }
    }

    pub fn fill_gradient_rect(&mut self, rect: Rect, grad: LinearGradient, radius: f32) {
        if rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = (rect.x.floor() as i32).max(cx0);
        let y0 = (rect.y.floor() as i32).max(cy0);
        let x1 = ((rect.x + rect.width).ceil() as i32).min(cx1);
        let y1 = ((rect.y + rect.height).ceil() as i32).min(cy1);
        let r = radius.min(rect.width * 0.5).min(rect.height * 0.5).max(0.0);

        // CSS angle: 0deg = bottom-to-top, 90deg = left-to-right, 180deg = top-to-bottom.
        let rad = grad.angle_deg.to_radians();
        let dx = rad.sin();
        let dy = -rad.cos();
        let cx = rect.x + rect.width * 0.5;
        let cy = rect.y + rect.height * 0.5;
        let half_len = ((rect.width * dx.abs()) + (rect.height * dy.abs())) * 0.5;
        let inv_len = if half_len > 0.001 {
            0.5 / half_len
        } else {
            0.0
        };

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let cov = if r > 0.5 {
                    let dist = rounded_rect_sdf(px, py, rect, r);
                    if dist >= 0.5 {
                        continue;
                    }
                    (0.5 - dist).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                let proj = (px - cx) * dx + (py - cy) * dy;
                let t = (0.5 + proj * inv_len).clamp(0.0, 1.0);
                let col = Color::rgba(
                    (grad.start.r as f32 * (1.0 - t) + grad.end.r as f32 * t).round() as u8,
                    (grad.start.g as f32 * (1.0 - t) + grad.end.g as f32 * t).round() as u8,
                    (grad.start.b as f32 * (1.0 - t) + grad.end.b as f32 * t).round() as u8,
                    (grad.start.a as f32 * (1.0 - t) + grad.end.a as f32 * t).round() as u8,
                );
                self.blend_pixel_cov(x, y, col, cov);
            }
        }
    }

    pub fn tile_image_in_rect(&mut self, rect: Rect, img: &DecodedImage, radius: f32) {
        if img.width == 0 || img.height == 0 || rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = (rect.x.floor() as i32).max(cx0);
        let y0 = (rect.y.floor() as i32).max(cy0);
        let x1 = ((rect.x + rect.width).ceil() as i32).min(cx1);
        let y1 = ((rect.y + rect.height).ceil() as i32).min(cy1);
        let r = radius.min(rect.width * 0.5).min(rect.height * 0.5).max(0.0);
        let ox = rect.x.floor() as i32;
        let oy = rect.y.floor() as i32;

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            let sy = (y - oy).rem_euclid(img.height as i32) as usize;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let cov = if r > 0.5 {
                    let dist = rounded_rect_sdf(px, py, rect, r);
                    if dist >= 0.5 {
                        continue;
                    }
                    (0.5 - dist).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                let sx = (x - ox).rem_euclid(img.width as i32) as usize;
                let base = (sy * (img.width as usize) + sx) * 4;
                let col = Color::rgba(
                    img.pixels[base],
                    img.pixels[base + 1],
                    img.pixels[base + 2],
                    img.pixels[base + 3],
                );
                self.blend_pixel_cov(x, y, col, cov);
            }
        }
    }

    pub fn paint_background_image(
        &mut self,
        rect: Rect,
        img: &DecodedImage,
        radius: f32,
        bg_size: BackgroundSize,
        bg_repeat: BackgroundRepeat,
    ) {
        if img.width == 0 || img.height == 0 || rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        match bg_size {
            BackgroundSize::Cover => {
                self.blit_image_fit(rect, img, ObjectFit::Cover, radius);
            }
            BackgroundSize::Contain => {
                self.blit_image_fit(rect, img, ObjectFit::Contain, radius);
            }
            BackgroundSize::Auto => match bg_repeat {
                BackgroundRepeat::Repeat => {
                    self.tile_image_in_rect(rect, img, radius);
                }
                BackgroundRepeat::NoRepeat => {
                    self.blit_image_fit(rect, img, ObjectFit::None, radius);
                }
                BackgroundRepeat::RepeatX | BackgroundRepeat::RepeatY => {
                    self.tile_image_in_rect(rect, img, radius);
                }
            },
        }
    }

    pub fn blit_image(&mut self, rect: Rect, img: &DecodedImage) {
        self.blit_image_fit(rect, img, ObjectFit::Fill, 0.0);
    }

    pub fn blit_image_fit(
        &mut self,
        rect: Rect,
        img: &DecodedImage,
        fit: ObjectFit,
        radius: f32,
    ) {
        if img.width == 0 || img.height == 0 || rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let iw = img.width as usize;
        let ih = img.height as usize;
        let img_w = img.width as f32;
        let img_h = img.height as f32;

        let effective_fit = match fit {
            ObjectFit::ScaleDown => {
                if img_w > rect.width || img_h > rect.height {
                    ObjectFit::Contain
                } else {
                    ObjectFit::None
                }
            }
            other => other,
        };

        let (draw_x, draw_y, draw_w, draw_h) = match effective_fit {
            ObjectFit::Fill => (rect.x, rect.y, rect.width, rect.height),
            ObjectFit::Contain => {
                let scale = (rect.width / img_w).min(rect.height / img_h);
                let w = img_w * scale;
                let h = img_h * scale;
                (
                    rect.x + (rect.width - w) * 0.5,
                    rect.y + (rect.height - h) * 0.5,
                    w,
                    h,
                )
            }
            ObjectFit::Cover => {
                let scale = (rect.width / img_w).max(rect.height / img_h);
                let w = img_w * scale;
                let h = img_h * scale;
                (
                    rect.x + (rect.width - w) * 0.5,
                    rect.y + (rect.height - h) * 0.5,
                    w,
                    h,
                )
            }
            ObjectFit::None | ObjectFit::ScaleDown => (
                rect.x + (rect.width - img_w) * 0.5,
                rect.y + (rect.height - img_h) * 0.5,
                img_w,
                img_h,
            ),
        };

        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = (rect.x.floor() as i32).max(cx0);
        let y0 = (rect.y.floor() as i32).max(cy0);
        let x1 = ((rect.x + rect.width).ceil() as i32).min(cx1);
        let y1 = ((rect.y + rect.height).ceil() as i32).min(cy1);
        let r = radius.min(rect.width * 0.5).min(rect.height * 0.5).max(0.0);

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            if py < draw_y || py >= draw_y + draw_h {
                continue;
            }
            let fy = (((py - draw_y) / draw_h) * img_h - 0.5)
                .clamp(0.0, (ih.saturating_sub(1)) as f32);
            let y_lo = fy.floor() as usize;
            let y_hi = (y_lo + 1).min(ih - 1);
            let wy = fy - y_lo as f32;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                if px < draw_x || px >= draw_x + draw_w {
                    continue;
                }
                let cov = if r > 0.5 {
                    let dist = rounded_rect_sdf(px, py, rect, r);
                    if dist >= 0.5 {
                        continue;
                    }
                    (0.5 - dist).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                let fx = (((px - draw_x) / draw_w) * img_w - 0.5)
                    .clamp(0.0, (iw.saturating_sub(1)) as f32);
                let x_lo = fx.floor() as usize;
                let x_hi = (x_lo + 1).min(iw - 1);
                let wx = fx - x_lo as f32;

                let p00 = (y_lo * iw + x_lo) * 4;
                let p10 = (y_lo * iw + x_hi) * 4;
                let p01 = (y_hi * iw + x_lo) * 4;
                let p11 = (y_hi * iw + x_hi) * 4;
                let w00 = (1.0 - wx) * (1.0 - wy);
                let w10 = wx * (1.0 - wy);
                let w01 = (1.0 - wx) * wy;
                let w11 = wx * wy;

                let a00 = img.pixels[p00 + 3] as f32;
                let a10 = img.pixels[p10 + 3] as f32;
                let a01 = img.pixels[p01 + 3] as f32;
                let a11 = img.pixels[p11 + 3] as f32;
                let a_sum = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
                if a_sum <= 0.5 {
                    continue;
                }
                let inv_a = 1.0 / a_sum;
                let red = ((img.pixels[p00] as f32 * a00 * w00
                    + img.pixels[p10] as f32 * a10 * w10
                    + img.pixels[p01] as f32 * a01 * w01
                    + img.pixels[p11] as f32 * a11 * w11)
                    * inv_a)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                let green = ((img.pixels[p00 + 1] as f32 * a00 * w00
                    + img.pixels[p10 + 1] as f32 * a10 * w10
                    + img.pixels[p01 + 1] as f32 * a01 * w01
                    + img.pixels[p11 + 1] as f32 * a11 * w11)
                    * inv_a)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                let blue = ((img.pixels[p00 + 2] as f32 * a00 * w00
                    + img.pixels[p10 + 2] as f32 * a10 * w10
                    + img.pixels[p01 + 2] as f32 * a01 * w01
                    + img.pixels[p11 + 2] as f32 * a11 * w11)
                    * inv_a)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                let alpha = a_sum.round().clamp(0.0, 255.0) as u8;
                self.blend_pixel_cov(x, y, Color::rgba(red, green, blue, alpha), cov);
            }
        }
    }

    pub fn draw_svg(
        &mut self,
        dom: &DomTree,
        svg_node: NodeId,
        rect: Rect,
        current_color: Color,
        mask_override: Option<Color>,
    ) {
        if rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let (vb_x, vb_y, vb_w, vb_h) = dom
            .element(svg_node)
            .and_then(|el| el.attr("viewbox"))
            .and_then(parse_viewbox)
            .unwrap_or((0.0, 0.0, rect.width, rect.height));
        if vb_w <= 0.0 || vb_h <= 0.0 {
            return;
        }
        let sx = rect.width / vb_w;
        let sy = rect.height / vb_h;
        let stroke_scale = sx.min(sy);
        let mut gradients: HashMap<String, SvgLinearGradient> = HashMap::new();
        collect_svg_gradients(dom, svg_node, &mut gradients);

        let inherited = SvgInherit {
            fill: dom.element(svg_node).and_then(|e| e.attr("fill")).map(str::to_string),
            stroke: dom.element(svg_node).and_then(|e| e.attr("stroke")).map(str::to_string),
            stroke_width: dom
                .element(svg_node)
                .and_then(|e| e.attr("stroke-width"))
                .and_then(|v| v.parse::<f32>().ok()),
        };

        self.draw_svg_children(
            dom,
            svg_node,
            rect,
            vb_x,
            vb_y,
            sx,
            sy,
            stroke_scale,
            current_color,
            mask_override,
            &gradients,
            &inherited,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_svg_children(
        &mut self,
        dom: &DomTree,
        parent: NodeId,
        rect: Rect,
        vb_x: f32,
        vb_y: f32,
        sx: f32,
        sy: f32,
        stroke_scale: f32,
        current_color: Color,
        mask_override: Option<Color>,
        gradients: &HashMap<String, SvgLinearGradient>,
        inherited: &SvgInherit,
    ) {
        for &child in &dom.get(parent).children {
            let NodeData::Element(ref el) = dom.get(child).data else {
                continue;
            };
            if el.tag == "defs" || el.tag == "lineargradient" || el.tag == "stop" {
                continue;
            }
            let raw_stroke = el.attr("stroke").or(inherited.stroke.as_deref());
            let raw_fill = el.attr("fill").or(inherited.fill.as_deref());

            let stroke_col = if let Some(mc) = mask_override {
                raw_stroke
                    .filter(|s| !s.eq_ignore_ascii_case("none"))
                    .map(|_| mc)
            } else {
                raw_stroke.and_then(|v| resolve_svg_color(v, current_color))
            };
            // In SVG, omitted `fill` defaults to black (or current_color / mask_override).
            let fill_paint = if let Some(mc) = mask_override {
                match raw_fill {
                    Some(f) if f.eq_ignore_ascii_case("none") => None,
                    _ => Some(SvgPaint::Solid(mc)),
                }
            } else {
                match raw_fill {
                    Some(f) => resolve_svg_paint(f, current_color, gradients),
                    None => {
                        if raw_stroke.is_none() {
                            Some(SvgPaint::Solid(current_color))
                        } else {
                            None
                        }
                    }
                }
            };

            let stroke_w = el
                .attr("stroke-width")
                .and_then(|v| v.parse::<f32>().ok())
                .or(inherited.stroke_width)
                .unwrap_or(1.0)
                * stroke_scale;

            match el.tag.as_str() {
                "path" => {
                    if let Some(d) = el.attr("d") {
                        let subpaths = parse_svg_path(d);
                        let screen_paths: Vec<Vec<(f32, f32)>> = subpaths
                            .into_iter()
                            .map(|pts| {
                                pts.into_iter()
                                    .map(|(px, py)| {
                                        (rect.x + (px - vb_x) * sx, rect.y + (py - vb_y) * sy)
                                    })
                                    .collect()
                            })
                            .collect();
                        if let Some(ref fp) = fill_paint {
                            self.fill_svg_polygons_paint(&screen_paths, fp);
                        }
                        if let Some(sc) = stroke_col {
                            let radius = (stroke_w * 0.5).max(0.5);
                            for pts in &screen_paths {
                                for pair in pts.windows(2) {
                                    self.draw_thick_line(
                                        pair[0].0, pair[0].1, pair[1].0, pair[1].1, radius, sc,
                                    );
                                }
                            }
                        }
                    }
                }
                "polygon" | "polyline" => {
                    if let Some(pts_str) = el.attr("points") {
                        let mut pts = parse_svg_points(pts_str);
                        if el.tag == "polygon" && pts.len() >= 3 {
                            pts.push(pts[0]);
                        }
                        let screen_pts: Vec<(f32, f32)> = pts
                            .into_iter()
                            .map(|(px, py)| (rect.x + (px - vb_x) * sx, rect.y + (py - vb_y) * sy))
                            .collect();
                        if el.tag == "polygon" {
                            if let Some(ref fp) = fill_paint {
                                self.fill_svg_polygons_paint(&[screen_pts.clone()], fp);
                            }
                        }
                        if let Some(sc) = stroke_col {
                            let radius = (stroke_w * 0.5).max(0.5);
                            for pair in screen_pts.windows(2) {
                                self.draw_thick_line(
                                    pair[0].0, pair[0].1, pair[1].0, pair[1].1, radius, sc,
                                );
                            }
                        }
                    }
                }
                "rect" => {
                    let x = el.attr("x").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let y = el.attr("y").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let w = el.attr("width").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let h = el.attr("height").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let rx = el.attr("rx").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0)
                        * stroke_scale;
                    let r = Rect {
                        x: rect.x + (x - vb_x) * sx,
                        y: rect.y + (y - vb_y) * sy,
                        width: w * sx,
                        height: h * sy,
                    };
                    if let Some(ref fp) = fill_paint {
                        match fp {
                            SvgPaint::Solid(fc) => self.fill_rounded_rect(r, *fc, rx),
                            SvgPaint::Gradient(g) => {
                                let grad = LinearGradient {
                                    angle_deg: 180.0,
                                    start: g.start,
                                    end: g.end,
                                };
                                self.fill_gradient_rect(r, grad, rx);
                            }
                        }
                    }
                    if let Some(sc) = stroke_col {
                        let bw = stroke_w.max(1.0);
                        self.draw_border(
                            r,
                            EdgeSizes {
                                top: bw,
                                right: bw,
                                bottom: bw,
                                left: bw,
                            },
                            sc,
                            sc,
                            sc,
                            sc,
                            rx,
                        );
                    }
                }
                "circle" => {
                    let cx = el.attr("cx").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let cy = el.attr("cy").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let cr = el.attr("r").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                    let px = rect.x + (cx - vb_x) * sx;
                    let py = rect.y + (cy - vb_y) * sy;
                    let pr = cr * stroke_scale;
                    if let Some(ref fp) = fill_paint {
                        let fc = match fp {
                            SvgPaint::Solid(c) => *c,
                            SvgPaint::Gradient(g) => g.sample(0.5),
                        };
                        self.fill_circle(px, py, pr, fc);
                    }
                    if let Some(sc) = stroke_col {
                        self.stroke_circle(px, py, pr, stroke_w.max(0.8), sc);
                    }
                }
                "g" => {
                    let next_inherit = SvgInherit {
                        fill: raw_fill.map(str::to_string),
                        stroke: raw_stroke.map(str::to_string),
                        stroke_width: el
                            .attr("stroke-width")
                            .and_then(|v| v.parse::<f32>().ok())
                            .or(inherited.stroke_width),
                    };
                    self.draw_svg_children(
                        dom,
                        child,
                        rect,
                        vb_x,
                        vb_y,
                        sx,
                        sy,
                        stroke_scale,
                        current_color,
                        mask_override,
                        gradients,
                        &next_inherit,
                    );
                }
                _ => {}
            }
        }
    }

    /// 4x4 supersampled even-odd scanline polygon filler supporting solid and gradient paints.
    fn fill_svg_polygons_paint(&mut self, subpaths: &[Vec<(f32, f32)>], paint: &SvgPaint) {
        if let SvgPaint::Solid(color) = paint {
            if color.a == 0 {
                return;
            }
        }
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let mut edges: Vec<(f32, f32, f32, f32)> = Vec::new();

        for path in subpaths {
            if path.len() < 3 {
                continue;
            }
            for &(x, y) in path {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
            for pair in path.windows(2) {
                edges.push((pair[0].0, pair[0].1, pair[1].0, pair[1].1));
            }
            let first = path[0];
            let last = *path.last().unwrap();
            if (first.0 - last.0).abs() > 0.001 || (first.1 - last.1).abs() > 0.001 {
                edges.push((last.0, last.1, first.0, first.1));
            }
        }
        if edges.is_empty() {
            return;
        }

        let (clip_x0, clip_y0, clip_x1, clip_y1) = self.active_clip();
        let x0 = (min_x.floor() as i32).max(clip_x0);
        let y0 = (min_y.floor() as i32).max(clip_y0);
        let x1 = (max_x.ceil() as i32).min(clip_x1);
        let y1 = (max_y.ceil() as i32).min(clip_y1);
        if x0 >= x1 || y0 >= y1 {
            return;
        }
        let bbox_h = (max_y - min_y).max(1.0);
        let bbox_w = (max_x - min_x).max(1.0);

        const SUB: usize = 4;
        const OFFSETS: [f32; SUB] = [0.125, 0.375, 0.625, 0.875];
        let mut xs: Vec<f32> = Vec::with_capacity(32);

        for py in y0..y1 {
            let row_w = (x1 - x0) as usize;
            let mut cov_row = vec![0u8; row_w];

            for &oy in &OFFSETS {
                let sy = py as f32 + oy;
                xs.clear();
                for &(ax, ay, bx, by) in &edges {
                    if (ay <= sy && by > sy) || (by <= sy && ay > sy) {
                        let t = (sy - ay) / (by - ay);
                        xs.push(ax + t * (bx - ax));
                    }
                }
                xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                for pair in xs.chunks_exact(2) {
                    let sx0 = pair[0];
                    let sx1 = pair[1];
                    let px_start = (sx0.floor() as i32).max(x0);
                    let px_end = (sx1.ceil() as i32).min(x1);
                    for px in px_start..px_end {
                        let mut hits = 0u8;
                        for &ox in &OFFSETS {
                            let sx = px as f32 + ox;
                            if sx >= sx0 && sx < sx1 {
                                hits += 1;
                            }
                        }
                        cov_row[(px - x0) as usize] += hits;
                    }
                }
            }

            let ty = ((py as f32 + 0.5 - min_y) / bbox_h).clamp(0.0, 1.0);
            for (i, &hits) in cov_row.iter().enumerate() {
                if hits > 0 {
                    let cov = hits as f32 / (SUB * SUB) as f32;
                    let col = match paint {
                        SvgPaint::Solid(c) => *c,
                        SvgPaint::Gradient(g) => {
                            let tx = (((x0 + i as i32) as f32 + 0.5 - min_x) / bbox_w).clamp(0.0, 1.0);
                            g.sample_xy(tx, ty)
                        }
                    };
                    self.blend_pixel_cov(x0 + i as i32, py, col, cov);
                }
            }
        }
    }

    fn fill_circle(&mut self, cx: f32, cy: f32, r: f32, color: Color) {
        let (clip_x0, clip_y0, clip_x1, clip_y1) = self.active_clip();
        let x0 = ((cx - r - 1.0).floor() as i32).max(clip_x0);
        let y0 = ((cy - r - 1.0).floor() as i32).max(clip_y0);
        let x1 = ((cx + r + 1.0).ceil() as i32).min(clip_x1);
        let y1 = ((cy + r + 1.0).ceil() as i32).min(clip_y1);
        for y in y0..y1 {
            let dy = y as f32 + 0.5 - cy;
            for x in x0..x1 {
                let dx = x as f32 + 0.5 - cx;
                let dist = (dx * dx + dy * dy).sqrt() - r;
                if dist < 0.5 {
                    self.blend_pixel_cov(x, y, color, (0.5 - dist).clamp(0.0, 1.0));
                }
            }
        }
    }

    fn stroke_circle(&mut self, cx: f32, cy: f32, r: f32, width: f32, color: Color) {
        let (clip_x0, clip_y0, clip_x1, clip_y1) = self.active_clip();
        let half = width * 0.5;
        let outer = r + half + 1.0;
        let x0 = ((cx - outer).floor() as i32).max(clip_x0);
        let y0 = ((cy - outer).floor() as i32).max(clip_y0);
        let x1 = ((cx + outer).ceil() as i32).min(clip_x1);
        let y1 = ((cy + outer).ceil() as i32).min(clip_y1);
        for y in y0..y1 {
            let dy = y as f32 + 0.5 - cy;
            for x in x0..x1 {
                let dx = x as f32 + 0.5 - cx;
                let ring_dist = ((dx * dx + dy * dy).sqrt() - r).abs() - half;
                if ring_dist < 0.5 {
                    self.blend_pixel_cov(x, y, color, (0.5 - ring_dist).clamp(0.0, 1.0));
                }
            }
        }
    }

    fn draw_thick_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, radius: f32, color: Color) {
        let (clip_x0, clip_y0, clip_x1, clip_y1) = self.active_clip();
        let min_x = ((x0.min(x1) - radius - 1.5).floor() as i32).max(clip_x0);
        let max_x = ((x0.max(x1) + radius + 1.5).ceil() as i32).min(clip_x1);
        let min_y = ((y0.min(y1) - radius - 1.5).floor() as i32).max(clip_y0);
        let max_y = ((y0.max(y1) + radius + 1.5).ceil() as i32).min(clip_y1);

        let vx = x1 - x0;
        let vy = y1 - y0;
        let len2 = vx * vx + vy * vy;

        for y in min_y..max_y {
            let py = y as f32 + 0.5;
            for x in min_x..max_x {
                let px = x as f32 + 0.5;
                let t = if len2 > 0.0001 {
                    (((px - x0) * vx + (py - y0) * vy) / len2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let proj_x = x0 + t * vx;
                let proj_y = y0 + t * vy;
                let dx = px - proj_x;
                let dy = py - proj_y;
                let dist = (dx * dx + dy * dy).sqrt() - radius;
                if dist < 0.5 {
                    self.blend_pixel_cov(x, y, color, (0.5 - dist).clamp(0.0, 1.0));
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_border(
        &mut self,
        rect: Rect,
        widths: EdgeSizes,
        top_color: Color,
        right_color: Color,
        bottom_color: Color,
        left_color: Color,
        radius: f32,
    ) {
        if rect.width <= 0.0 || rect.height <= 0.0 {
            return;
        }
        let r = radius.min(rect.width * 0.5).min(rect.height * 0.5).max(0.0);
        if r <= 0.5 {
            if widths.top > 0.0 && top_color.a > 0 {
                self.fill_rounded_rect(
                    Rect {
                        x: rect.x,
                        y: rect.y,
                        width: rect.width,
                        height: widths.top,
                    },
                    top_color,
                    0.0,
                );
            }
            if widths.bottom > 0.0 && bottom_color.a > 0 {
                self.fill_rounded_rect(
                    Rect {
                        x: rect.x,
                        y: rect.y + rect.height - widths.bottom,
                        width: rect.width,
                        height: widths.bottom,
                    },
                    bottom_color,
                    0.0,
                );
            }
            if widths.left > 0.0 && left_color.a > 0 {
                self.fill_rounded_rect(
                    Rect {
                        x: rect.x,
                        y: rect.y,
                        width: widths.left,
                        height: rect.height,
                    },
                    left_color,
                    0.0,
                );
            }
            if widths.right > 0.0 && right_color.a > 0 {
                self.fill_rounded_rect(
                    Rect {
                        x: rect.x + rect.width - widths.right,
                        y: rect.y,
                        width: widths.right,
                        height: rect.height,
                    },
                    right_color,
                    0.0,
                );
            }
            return;
        }

        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let x0 = (rect.x.floor() as i32).max(cx0);
        let y0 = (rect.y.floor() as i32).max(cy0);
        let x1 = ((rect.x + rect.width).ceil() as i32).min(cx1);
        let y1 = ((rect.y + rect.height).ceil() as i32).min(cy1);

        let bw = widths
            .top
            .max(widths.right)
            .max(widths.bottom)
            .max(widths.left)
            .max(1.0);
        let inner = Rect {
            x: rect.x + widths.left,
            y: rect.y + widths.top,
            width: (rect.width - widths.left - widths.right).max(0.0),
            height: (rect.height - widths.top - widths.bottom).max(0.0),
        };
        let inner_r = (r - bw).max(0.0);

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let outer_d = rounded_rect_sdf(px, py, rect, r);
                if outer_d >= 0.5 {
                    continue;
                }
                let inner_d = rounded_rect_sdf(px, py, inner, inner_r);
                if inner_d <= -0.5 {
                    continue;
                }
                let outer_cov = (0.5 - outer_d).clamp(0.0, 1.0);
                let inner_cov = (0.5 + inner_d).clamp(0.0, 1.0);
                let cov = outer_cov * inner_cov;
                if cov > 0.001 {
                    // Pick side color based on closest border edge.
                    let dl = (px - rect.x).abs();
                    let dr = (rect.x + rect.width - px).abs();
                    let dt = (py - rect.y).abs();
                    let db = (rect.y + rect.height - py).abs();
                    let col = if dt <= db && dt <= dl && dt <= dr {
                        top_color
                    } else if db <= dt && db <= dl && db <= dr {
                        bottom_color
                    } else if dl <= dr {
                        left_color
                    } else {
                        right_color
                    };
                    self.blend_pixel_cov(x, y, col, cov);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_text(
        &mut self,
        x: f32,
        y: f32,
        text: &str,
        color: Color,
        font_size: f32,
        bold: bool,
        letter_spacing: f32,
        underline: bool,
    ) {
        self.draw_text_styled(
            x,
            y,
            text,
            color,
            font_size,
            bold,
            false,
            letter_spacing,
            underline,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_text_styled(
        &mut self,
        x: f32,
        y: f32,
        text: &str,
        color: Color,
        font_size: f32,
        bold: bool,
        monospace: bool,
        letter_spacing: f32,
        underline: bool,
    ) {
        if color.a == 0 || text.is_empty() {
            return;
        }
        let fonts = global_fonts();
        if fonts.has_truetype() {
            let (cx0, cy0, cx1, cy1) = self.active_clip();
            let (ascent, _) = fonts.vertical_metrics_styled(font_size, bold, monospace);
            let baseline_y = y + ascent;
            let mut pen_x = x;
            let mut prev: Option<char> = None;

            for ch in text.chars() {
                if let Some(p) = prev {
                    pen_x += fonts.kern_styled(p, ch, font_size, bold, monospace);
                }
                if let Some(glyph) = fonts.rasterize_styled(ch, font_size, bold, monospace) {
                    let gx0 = pen_x.round() as i32 + glyph.xmin;
                    let gy0 = (baseline_y - glyph.ymin as f32 - glyph.height as f32).round() as i32;

                    if gx0 + glyph.width as i32 >= cx0
                        && gx0 < cx1
                        && gy0 + glyph.height as i32 >= cy0
                        && gy0 < cy1
                    {
                        for row in 0..glyph.height {
                            let sy = gy0 + row as i32;
                            if sy < cy0 || sy >= cy1 {
                                continue;
                            }
                            let row_off = row * glyph.width;
                            for col in 0..glyph.width {
                                let sx = gx0 + col as i32;
                                if sx < cx0 || sx >= cx1 {
                                    continue;
                                }
                                let cov = glyph.bitmap[row_off + col];
                                if cov > 0 {
                                    let a = ((color.a as u32 * cov as u32) / 255) as u8;
                                    if a > 0 {
                                        self.blend_pixel(
                                            sx,
                                            sy,
                                            Color::rgba(color.r, color.g, color.b, a),
                                        );
                                    }
                                }
                            }
                        }
                    }

                    pen_x += glyph.advance_width + letter_spacing;
                }
                prev = Some(ch);
            }

            if underline && pen_x > x {
                let uy = (baseline_y + 2.0).round();
                self.fill_rounded_rect(
                    Rect {
                        x,
                        y: uy,
                        width: pen_x - x,
                        height: (font_size / 14.0).clamp(1.0, 2.0),
                    },
                    color,
                    0.0,
                );
            }
            return;
        }

        // Emergency 8x16 bitmap fallback if no system TrueType fonts exist.
        self.draw_bitmap_fallback(x, y, text, color, font_size, bold);
    }

    fn draw_bitmap_fallback(
        &mut self,
        x: f32,
        y: f32,
        text: &str,
        color: Color,
        font_size: f32,
        bold: bool,
    ) {
        let (cx0, cy0, cx1, cy1) = self.active_clip();
        let scale = (font_size / 16.0).max(0.5);
        let cell_w = 8.0 * scale;
        let cell_h = 16.0 * scale;
        let draw_w = cell_w.ceil() as i32;
        let draw_h = cell_h.ceil() as i32;

        let mut pen_x = x;
        for ch in text.chars() {
            let mapped = match ch {
                '\u{2026}' => '.',
                '\u{00D7}' => 'x',
                other => other,
            };
            let glyph = glyph_8x8(mapped);
            let gx0 = pen_x.round() as i32;
            let gy0 = y.round() as i32;

            if gx0 + draw_w >= cx0 && gx0 < cx1 && gy0 + draw_h >= cy0 && gy0 < cy1 {
                for py in 0..draw_h {
                    let screen_y = gy0 + py;
                    if screen_y < cy0 || screen_y >= cy1 {
                        continue;
                    }
                    let cell_row = (py as f32 / scale) as i32;
                    if !(2..14).contains(&cell_row) {
                        continue;
                    }
                    let src_row = (((cell_row - 2) * 8) / 12).clamp(0, 7) as usize;
                    let bits = glyph[src_row];
                    if bits == 0 {
                        continue;
                    }
                    for px in 0..draw_w {
                        let screen_x = gx0 + px;
                        if screen_x < cx0 || screen_x >= cx1 {
                            continue;
                        }
                        let src_col = ((px as f32 / scale) as i32).clamp(0, 7) as usize;
                        if ((bits >> (7 - src_col)) & 1) != 0 {
                            self.blend_pixel(screen_x, screen_y, color);
                            if bold && screen_x + 1 < cx1 {
                                self.blend_pixel(screen_x + 1, screen_y, color);
                            }
                        }
                    }
                }
            }
            pen_x += cell_w;
        }
    }

    pub fn write_argb_u32(&self, dst: &mut [u32]) {
        let len = dst.len().min((self.width as usize) * (self.height as usize));
        for i in 0..len {
            let base = i * 4;
            let r = self.pixels[base] as u32;
            let g = self.pixels[base + 1] as u32;
            let b = self.pixels[base + 2] as u32;
            // Set opaque alpha (0xFF) so Wayland/X11 compositors never treat
            // the window surface as a transparent overlay.
            dst[i] = 0xFF00_0000 | (r << 16) | (g << 8) | b;
        }
    }
}

/// Signed distance from `(px, py)` to a rounded rectangle (negative inside, positive outside).
#[inline]
fn rounded_rect_sdf(px: f32, py: f32, rect: Rect, r: f32) -> f32 {
    let cx = rect.x + rect.width * 0.5;
    let cy = rect.y + rect.height * 0.5;
    let hx = (rect.width * 0.5 - r).max(0.0);
    let hy = (rect.height * 0.5 - r).max(0.0);
    let qx = (px - cx).abs() - hx;
    let qy = (py - cy).abs() - hy;
    let out_dist = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let in_dist = qx.max(qy).min(0.0);
    out_dist + in_dist - r
}

fn parse_viewbox(vb: &str) -> Option<(f32, f32, f32, f32)> {
    let nums: Vec<f32> = vb
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    if nums.len() == 4 {
        Some((nums[0], nums[1], nums[2], nums[3]))
    } else {
        None
    }
}

#[derive(Debug, Clone)]
struct SvgLinearGradient {
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    start: Color,
    end: Color,
}

impl SvgLinearGradient {
    fn sample(&self, t: f32) -> Color {
        let t = t.clamp(0.0, 1.0);
        Color::rgba(
            (self.start.r as f32 * (1.0 - t) + self.end.r as f32 * t).round() as u8,
            (self.start.g as f32 * (1.0 - t) + self.end.g as f32 * t).round() as u8,
            (self.start.b as f32 * (1.0 - t) + self.end.b as f32 * t).round() as u8,
            (self.start.a as f32 * (1.0 - t) + self.end.a as f32 * t).round() as u8,
        )
    }

    fn sample_xy(&self, tx: f32, ty: f32) -> Color {
        let dx = self.x2 - self.x1;
        let dy = self.y2 - self.y1;
        let len2 = dx * dx + dy * dy;
        let t = if len2 > 1e-6 {
            ((tx - self.x1) * dx + (ty - self.y1) * dy) / len2
        } else {
            ty
        };
        self.sample(t)
    }
}

#[derive(Debug, Clone)]
enum SvgPaint {
    Solid(Color),
    Gradient(SvgLinearGradient),
}

#[derive(Debug, Default)]
struct SvgInherit {
    fill: Option<String>,
    stroke: Option<String>,
    stroke_width: Option<f32>,
}

fn parse_svg_unit(s: Option<&str>, default: f32) -> f32 {
    let Some(raw) = s else {
        return default;
    };
    let t = raw.trim();
    if let Some(pct) = t.strip_suffix('%') {
        pct.trim().parse::<f32>().map(|v| v / 100.0).unwrap_or(default)
    } else {
        t.parse::<f32>().unwrap_or(default)
    }
}

fn collect_svg_gradients(
    dom: &DomTree,
    node: NodeId,
    out: &mut HashMap<String, SvgLinearGradient>,
) {
    for &child in &dom.get(node).children {
        let NodeData::Element(ref el) = dom.get(child).data else {
            continue;
        };
        if el.tag == "lineargradient" {
            if let Some(id) = el.id.as_deref().or_else(|| el.attr("id")) {
                let x1 = parse_svg_unit(el.attr("x1"), 0.0);
                let y1 = parse_svg_unit(el.attr("y1"), 0.0);
                let x2 = parse_svg_unit(el.attr("x2"), 1.0);
                let y2 = parse_svg_unit(el.attr("y2"), 0.0);
                let mut stops: Vec<(f32, Color)> = Vec::new();
                for &sc in &dom.get(child).children {
                    if let NodeData::Element(ref sel) = dom.get(sc).data {
                        if sel.tag == "stop" {
                            let off = parse_svg_unit(sel.attr("offset"), 0.0);
                            if let Some(col) = sel.attr("stop-color").and_then(parse_color) {
                                stops.push((off, col));
                            }
                        }
                    }
                }
                if let (Some(first), Some(last)) = (stops.first(), stops.last()) {
                    out.insert(
                        id.to_string(),
                        SvgLinearGradient {
                            x1,
                            y1,
                            x2,
                            y2,
                            start: first.1,
                            end: last.1,
                        },
                    );
                }
            }
        } else {
            collect_svg_gradients(dom, child, out);
        }
    }
}

fn resolve_svg_paint(
    val: &str,
    current_color: Color,
    gradients: &HashMap<String, SvgLinearGradient>,
) -> Option<SvgPaint> {
    let s = val.trim();
    if s.eq_ignore_ascii_case("none") {
        return None;
    }
    if let Some(rest) = s
        .strip_prefix("url(")
        .and_then(|r| r.strip_suffix(')'))
    {
        let id = rest
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim_start_matches('#');
        if let Some(g) = gradients.get(id) {
            return Some(SvgPaint::Gradient(g.clone()));
        }
        return None;
    }
    resolve_svg_color(s, current_color).map(SvgPaint::Solid)
}

fn resolve_svg_color(val: &str, current_color: Color) -> Option<Color> {
    let s = val.trim();
    if s.eq_ignore_ascii_case("none") {
        return None;
    }
    if s.eq_ignore_ascii_case("currentColor") {
        return Some(current_color);
    }
    parse_color(s)
}

fn parse_svg_points(s: &str) -> Vec<(f32, f32)> {
    let nums: Vec<f32> = s
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|t| !t.is_empty())
        .filter_map(|t| t.parse::<f32>().ok())
        .collect();
    nums.chunks_exact(2).map(|p| (p[0], p[1])).collect()
}

/// Tokenizes and flattens SVG path `d` supporting M/m, L/l, H/h, V/v, C/c, S/s, Q/q, A/a, Z/z.
fn parse_svg_path(d: &str) -> Vec<Vec<(f32, f32)>> {
    let mut tokens: Vec<String> = Vec::new();
    let bytes = d.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch.is_ascii_whitespace() || ch == ',' {
            i += 1;
            continue;
        }
        if ch.is_ascii_alphabetic() {
            tokens.push(ch.to_string());
            i += 1;
            continue;
        }
        // Parse a number (handling compact SVG notation like `.5.3` or `1-2`).
        let start = i;
        if bytes[i] == b'-' || bytes[i] == b'+' {
            i += 1;
        }
        let mut seen_dot = false;
        while i < bytes.len() {
            let b = bytes[i];
            if b.is_ascii_digit() {
                i += 1;
            } else if b == b'.' && !seen_dot {
                seen_dot = true;
                i += 1;
            } else if (b == b'e' || b == b'E') && i + 1 < bytes.len() {
                i += 1;
                if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                    i += 1;
                }
            } else {
                break;
            }
        }
        if i > start {
            tokens.push(d[start..i].to_string());
        } else {
            i += 1;
        }
    }

    let mut paths: Vec<Vec<(f32, f32)>> = Vec::new();
    let mut current: Vec<(f32, f32)> = Vec::new();
    let mut cx = 0.0f32;
    let mut cy = 0.0f32;
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut last_ctrl: Option<(f32, f32)> = None;
    let mut cmd = 'M';
    let mut idx = 0usize;

    let read_f = |tokens: &[String], k: usize| -> Option<f32> {
        tokens.get(k).and_then(|s| s.parse::<f32>().ok())
    };

    while idx < tokens.len() {
        let tok = &tokens[idx];
        if tok.len() == 1 && tok.as_bytes()[0].is_ascii_alphabetic() {
            cmd = tok.chars().next().unwrap();
            idx += 1;
            if cmd == 'Z' || cmd == 'z' {
                if !current.is_empty() {
                    current.push((sx, sy));
                    cx = sx;
                    cy = sy;
                }
                last_ctrl = None;
                continue;
            }
        }

        match cmd {
            'M' | 'm' => {
                if let (Some(x), Some(y)) = (read_f(&tokens, idx), read_f(&tokens, idx + 1)) {
                    if !current.is_empty() {
                        paths.push(std::mem::take(&mut current));
                    }
                    if cmd == 'm' {
                        cx += x;
                        cy += y;
                    } else {
                        cx = x;
                        cy = y;
                    }
                    sx = cx;
                    sy = cy;
                    current.push((cx, cy));
                    cmd = if cmd == 'm' { 'l' } else { 'L' };
                    last_ctrl = None;
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            'L' | 'l' => {
                if let (Some(x), Some(y)) = (read_f(&tokens, idx), read_f(&tokens, idx + 1)) {
                    if cmd == 'l' {
                        cx += x;
                        cy += y;
                    } else {
                        cx = x;
                        cy = y;
                    }
                    current.push((cx, cy));
                    last_ctrl = None;
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            'H' | 'h' => {
                if let Some(x) = read_f(&tokens, idx) {
                    cx = if cmd == 'h' { cx + x } else { x };
                    current.push((cx, cy));
                    last_ctrl = None;
                }
                idx += 1;
            }
            'V' | 'v' => {
                if let Some(y) = read_f(&tokens, idx) {
                    cy = if cmd == 'v' { cy + y } else { y };
                    current.push((cx, cy));
                    last_ctrl = None;
                }
                idx += 1;
            }
            'C' | 'c' => {
                if let (Some(x1), Some(y1), Some(x2), Some(y2), Some(x), Some(y)) = (
                    read_f(&tokens, idx),
                    read_f(&tokens, idx + 1),
                    read_f(&tokens, idx + 2),
                    read_f(&tokens, idx + 3),
                    read_f(&tokens, idx + 4),
                    read_f(&tokens, idx + 5),
                ) {
                    let (p1x, p1y, p2x, p2y, p3x, p3y) = if cmd == 'c' {
                        (cx + x1, cy + y1, cx + x2, cy + y2, cx + x, cy + y)
                    } else {
                        (x1, y1, x2, y2, x, y)
                    };
                    flatten_cubic(&mut current, (cx, cy), (p1x, p1y), (p2x, p2y), (p3x, p3y), 10);
                    cx = p3x;
                    cy = p3y;
                    last_ctrl = Some((p2x, p2y));
                    idx += 6;
                } else {
                    idx += 1;
                }
            }
            'S' | 's' => {
                if let (Some(x2), Some(y2), Some(x), Some(y)) = (
                    read_f(&tokens, idx),
                    read_f(&tokens, idx + 1),
                    read_f(&tokens, idx + 2),
                    read_f(&tokens, idx + 3),
                ) {
                    let (p1x, p1y) = if let Some((lx, ly)) = last_ctrl {
                        (2.0 * cx - lx, 2.0 * cy - ly)
                    } else {
                        (cx, cy)
                    };
                    let (p2x, p2y, p3x, p3y) = if cmd == 's' {
                        (cx + x2, cy + y2, cx + x, cy + y)
                    } else {
                        (x2, y2, x, y)
                    };
                    flatten_cubic(&mut current, (cx, cy), (p1x, p1y), (p2x, p2y), (p3x, p3y), 10);
                    cx = p3x;
                    cy = p3y;
                    last_ctrl = Some((p2x, p2y));
                    idx += 4;
                } else {
                    idx += 1;
                }
            }
            'Q' | 'q' => {
                if let (Some(x1), Some(y1), Some(x), Some(y)) = (
                    read_f(&tokens, idx),
                    read_f(&tokens, idx + 1),
                    read_f(&tokens, idx + 2),
                    read_f(&tokens, idx + 3),
                ) {
                    let (p1x, p1y, p2x, p2y) = if cmd == 'q' {
                        (cx + x1, cy + y1, cx + x, cy + y)
                    } else {
                        (x1, y1, x, y)
                    };
                    flatten_quad(&mut current, (cx, cy), (p1x, p1y), (p2x, p2y), 10);
                    cx = p2x;
                    cy = p2y;
                    last_ctrl = Some((p1x, p1y));
                    idx += 4;
                } else {
                    idx += 1;
                }
            }
            'A' | 'a' => {
                if let (Some(rx), Some(ry), Some(xrot), Some(large), Some(sweep), Some(x), Some(y)) = (
                    read_f(&tokens, idx),
                    read_f(&tokens, idx + 1),
                    read_f(&tokens, idx + 2),
                    read_f(&tokens, idx + 3),
                    read_f(&tokens, idx + 4),
                    read_f(&tokens, idx + 5),
                    read_f(&tokens, idx + 6),
                ) {
                    let (ex, ey) = if cmd == 'a' { (cx + x, cy + y) } else { (x, y) };
                    flatten_arc(
                        &mut current,
                        (cx, cy),
                        (ex, ey),
                        rx.abs(),
                        ry.abs(),
                        xrot,
                        large > 0.5,
                        sweep > 0.5,
                        16,
                    );
                    cx = ex;
                    cy = ey;
                    last_ctrl = None;
                    idx += 7;
                } else {
                    idx += 1;
                }
            }
            _ => {
                idx += 1;
            }
        }
    }

    if !current.is_empty() {
        paths.push(current);
    }
    paths
}

fn flatten_cubic(
    out: &mut Vec<(f32, f32)>,
    p0: (f32, f32),
    p1: (f32, f32),
    p2: (f32, f32),
    p3: (f32, f32),
    steps: usize,
) {
    for s in 1..=steps {
        let t = s as f32 / steps as f32;
        let u = 1.0 - t;
        let x = u * u * u * p0.0
            + 3.0 * u * u * t * p1.0
            + 3.0 * u * t * t * p2.0
            + t * t * t * p3.0;
        let y = u * u * u * p0.1
            + 3.0 * u * u * t * p1.1
            + 3.0 * u * t * t * p2.1
            + t * t * t * p3.1;
        out.push((x, y));
    }
}

fn flatten_quad(
    out: &mut Vec<(f32, f32)>,
    p0: (f32, f32),
    p1: (f32, f32),
    p2: (f32, f32),
    steps: usize,
) {
    for s in 1..=steps {
        let t = s as f32 / steps as f32;
        let u = 1.0 - t;
        let x = u * u * p0.0 + 2.0 * u * t * p1.0 + t * t * p2.0;
        let y = u * u * p0.1 + 2.0 * u * t * p1.1 + t * t * p2.1;
        out.push((x, y));
    }
}

#[allow(clippy::too_many_arguments)]
fn flatten_arc(
    out: &mut Vec<(f32, f32)>,
    p0: (f32, f32),
    p1: (f32, f32),
    mut rx: f32,
    mut ry: f32,
    x_rot_deg: f32,
    large_arc: bool,
    sweep: bool,
    steps: usize,
) {
    if (p0.0 - p1.0).abs() < 1e-4 && (p0.1 - p1.1).abs() < 1e-4 {
        return;
    }
    if rx < 1e-4 || ry < 1e-4 {
        out.push(p1);
        return;
    }
    let phi = x_rot_deg.to_radians();
    let cos_p = phi.cos();
    let sin_p = phi.sin();
    let dx2 = (p0.0 - p1.0) * 0.5;
    let dy2 = (p0.1 - p1.1) * 0.5;
    let x1p = cos_p * dx2 + sin_p * dy2;
    let y1p = -sin_p * dx2 + cos_p * dy2;

    let lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if lam > 1.0 {
        let s = lam.sqrt();
        rx *= s;
        ry *= s;
    }

    let num = (rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p).max(0.0);
    let den = (rx * rx * y1p * y1p + ry * ry * x1p * x1p).max(1e-8);
    let sign = if large_arc == sweep { -1.0 } else { 1.0 };
    let coef = sign * (num / den).sqrt();
    let cxp = coef * (rx * y1p / ry);
    let cyp = coef * (-ry * x1p / rx);

    let cx = cos_p * cxp - sin_p * cyp + (p0.0 + p1.0) * 0.5;
    let cy = sin_p * cxp + cos_p * cyp + (p0.1 + p1.1) * 0.5;

    let vec_angle = |ux: f32, uy: f32, vx: f32, vy: f32| -> f32 {
        let dot = ux * vx + uy * vy;
        let len = ((ux * ux + uy * uy) * (vx * vx + vy * vy)).sqrt().max(1e-8);
        let mut ang = (dot / len).clamp(-1.0, 1.0).acos();
        if ux * vy - uy * vx < 0.0 {
            ang = -ang;
        }
        ang
    };

    let theta1 = vec_angle(1.0, 0.0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let mut dtheta = vec_angle(
        (x1p - cxp) / rx,
        (y1p - cyp) / ry,
        (-x1p - cxp) / rx,
        (-y1p - cyp) / ry,
    );
    if !sweep && dtheta > 0.0 {
        dtheta -= std::f32::consts::TAU;
    } else if sweep && dtheta < 0.0 {
        dtheta += std::f32::consts::TAU;
    }

    for s in 1..=steps {
        let ang = theta1 + dtheta * (s as f32 / steps as f32);
        let ex = rx * ang.cos();
        let ey = ry * ang.sin();
        let px = cos_p * ex - sin_p * ey + cx;
        let py = sin_p * ex + cos_p * ey + cy;
        out.push((px, py));
    }
}

/// Encodes an RGBA8 image into a valid PNG byte stream (pure Rust).
pub fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    assert_eq!(rgba.len(), (width as usize) * (height as usize) * 4);

    let mut out = Vec::with_capacity(rgba.len() + 1024);
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8);
    ihdr.push(6);
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    write_png_chunk(&mut out, b"IHDR", &ihdr);

    let row_bytes = (width as usize) * 4;
    let mut raw = Vec::with_capacity((row_bytes + 1) * (height as usize));
    for y in 0..height as usize {
        raw.push(0);
        let start = y * row_bytes;
        raw.extend_from_slice(&rgba[start..start + row_bytes]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);

    let mut offset = 0usize;
    let mut adler_a: u32 = 1;
    let mut adler_b: u32 = 0;

    while offset < raw.len() {
        let chunk_len = (raw.len() - offset).min(65535);
        let is_final = offset + chunk_len >= raw.len();
        zlib.push(if is_final { 0x01 } else { 0x00 });
        let len_u16 = chunk_len as u16;
        let nlen_u16 = !len_u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&nlen_u16.to_le_bytes());
        let slice = &raw[offset..offset + chunk_len];
        zlib.extend_from_slice(slice);

        for &b in slice {
            adler_a = (adler_a + b as u32) % 65521;
            adler_b = (adler_b + adler_a) % 65521;
        }
        offset += chunk_len;
    }

    let adler32 = (adler_b << 16) | adler_a;
    zlib.extend_from_slice(&adler32.to_be_bytes());

    write_png_chunk(&mut out, b"IDAT", &zlib);
    write_png_chunk(&mut out, b"IEND", &[]);
    out
}

pub fn write_png<P: AsRef<Path>>(path: P, canvas: &Canvas) -> io::Result<()> {
    let bytes = encode_png(canvas.width, canvas.height, &canvas.pixels);
    let mut file = File::create(path)?;
    file.write_all(&bytes)?;
    Ok(())
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc = 0xFFFF_FFFFu32;
    crc = crc32_update(crc, chunk_type);
    crc = crc32_update(crc, data);
    out.extend_from_slice(&(!crc).to_be_bytes());
}

fn crc32_update(mut crc: u32, data: &[u8]) -> u32 {
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    crc
}

fn glyph_8x8(ch: char) -> [u8; 8] {
    match ch {
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        '!' => [0x18, 0x18, 0x18, 0x18, 0x18, 0x00, 0x18, 0x00],
        '"' => [0x66, 0x66, 0x24, 0x00, 0x00, 0x00, 0x00, 0x00],
        '#' => [0x6C, 0x6C, 0xFE, 0x6C, 0xFE, 0x6C, 0x6C, 0x00],
        '$' => [0x18, 0x3E, 0x60, 0x3C, 0x06, 0x7C, 0x18, 0x00],
        '%' => [0x00, 0xC6, 0xCC, 0x18, 0x30, 0x66, 0xC6, 0x00],
        '&' => [0x38, 0x6C, 0x38, 0x76, 0xDC, 0xCC, 0x76, 0x00],
        '\'' => [0x18, 0x18, 0x30, 0x00, 0x00, 0x00, 0x00, 0x00],
        '(' => [0x0C, 0x18, 0x30, 0x30, 0x30, 0x18, 0x0C, 0x00],
        ')' => [0x30, 0x18, 0x0C, 0x0C, 0x0C, 0x18, 0x30, 0x00],
        '*' => [0x00, 0x66, 0x3C, 0xFF, 0x3C, 0x66, 0x00, 0x00],
        '+' => [0x00, 0x18, 0x18, 0x7E, 0x18, 0x18, 0x00, 0x00],
        ',' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x30],
        '-' => [0x00, 0x00, 0x00, 0x7E, 0x00, 0x00, 0x00, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x00],
        '/' => [0x06, 0x0C, 0x18, 0x30, 0x60, 0xC0, 0x80, 0x00],
        '0' => [0x3C, 0x66, 0x6E, 0x76, 0x66, 0x66, 0x3C, 0x00],
        '1' => [0x18, 0x38, 0x18, 0x18, 0x18, 0x18, 0x7E, 0x00],
        '2' => [0x3C, 0x66, 0x06, 0x1C, 0x30, 0x60, 0x7E, 0x00],
        '3' => [0x3C, 0x66, 0x06, 0x1C, 0x06, 0x66, 0x3C, 0x00],
        '4' => [0x0C, 0x1C, 0x3C, 0x6C, 0x7E, 0x0C, 0x0C, 0x00],
        '5' => [0x7E, 0x60, 0x7C, 0x06, 0x06, 0x66, 0x3C, 0x00],
        '6' => [0x1C, 0x30, 0x60, 0x7C, 0x66, 0x66, 0x3C, 0x00],
        '7' => [0x7E, 0x66, 0x0C, 0x18, 0x18, 0x18, 0x18, 0x00],
        '8' => [0x3C, 0x66, 0x66, 0x3C, 0x66, 0x66, 0x3C, 0x00],
        '9' => [0x3C, 0x66, 0x66, 0x3E, 0x06, 0x0C, 0x38, 0x00],
        ':' => [0x00, 0x18, 0x18, 0x00, 0x18, 0x18, 0x00, 0x00],
        ';' => [0x00, 0x18, 0x18, 0x00, 0x18, 0x18, 0x30, 0x00],
        '<' => [0x0C, 0x18, 0x30, 0x60, 0x30, 0x18, 0x0C, 0x00],
        '=' => [0x00, 0x00, 0x7E, 0x00, 0x7E, 0x00, 0x00, 0x00],
        '>' => [0x30, 0x18, 0x0C, 0x06, 0x0C, 0x18, 0x30, 0x00],
        '?' => [0x3C, 0x66, 0x06, 0x1C, 0x18, 0x00, 0x18, 0x00],
        '@' => [0x3C, 0x66, 0x6E, 0x6A, 0x6E, 0x60, 0x3C, 0x00],
        'A' => [0x18, 0x3C, 0x66, 0x66, 0x7E, 0x66, 0x66, 0x00],
        'B' => [0x7C, 0x66, 0x66, 0x7C, 0x66, 0x66, 0x7C, 0x00],
        'C' => [0x3C, 0x66, 0x60, 0x60, 0x60, 0x66, 0x3C, 0x00],
        'D' => [0x78, 0x6C, 0x66, 0x66, 0x66, 0x6C, 0x78, 0x00],
        'E' => [0x7E, 0x60, 0x60, 0x78, 0x60, 0x60, 0x7E, 0x00],
        'F' => [0x7E, 0x60, 0x60, 0x78, 0x60, 0x60, 0x60, 0x00],
        'G' => [0x3C, 0x66, 0x60, 0x6E, 0x66, 0x66, 0x3E, 0x00],
        'H' => [0x66, 0x66, 0x66, 0x7E, 0x66, 0x66, 0x66, 0x00],
        'I' => [0x3C, 0x18, 0x18, 0x18, 0x18, 0x18, 0x3C, 0x00],
        'J' => [0x1E, 0x0C, 0x0C, 0x0C, 0x6C, 0x6C, 0x38, 0x00],
        'K' => [0x66, 0x6C, 0x78, 0x70, 0x78, 0x6C, 0x66, 0x00],
        'L' => [0x60, 0x60, 0x60, 0x60, 0x60, 0x60, 0x7E, 0x00],
        'M' => [0x63, 0x77, 0x7F, 0x6B, 0x63, 0x63, 0x63, 0x00],
        'N' => [0x66, 0x76, 0x7E, 0x7E, 0x6E, 0x66, 0x66, 0x00],
        'O' => [0x3C, 0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x00],
        'P' => [0x7C, 0x66, 0x66, 0x7C, 0x60, 0x60, 0x60, 0x00],
        'Q' => [0x3C, 0x66, 0x66, 0x66, 0x6A, 0x6C, 0x36, 0x00],
        'R' => [0x7C, 0x66, 0x66, 0x7C, 0x6C, 0x66, 0x66, 0x00],
        'S' => [0x3C, 0x66, 0x60, 0x3C, 0x06, 0x66, 0x3C, 0x00],
        'T' => [0x7E, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x00],
        'U' => [0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x00],
        'V' => [0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x18, 0x00],
        'W' => [0x63, 0x63, 0x63, 0x6B, 0x7F, 0x77, 0x63, 0x00],
        'X' => [0x66, 0x66, 0x3C, 0x18, 0x3C, 0x66, 0x66, 0x00],
        'Y' => [0x66, 0x66, 0x66, 0x3C, 0x18, 0x18, 0x18, 0x00],
        'Z' => [0x7E, 0x06, 0x0C, 0x18, 0x30, 0x60, 0x7E, 0x00],
        '[' => [0x3C, 0x30, 0x30, 0x30, 0x30, 0x30, 0x3C, 0x00],
        '\\' => [0xC0, 0x60, 0x30, 0x18, 0x0C, 0x06, 0x02, 0x00],
        ']' => [0x3C, 0x0C, 0x0C, 0x0C, 0x0C, 0x0C, 0x3C, 0x00],
        '^' => [0x18, 0x3C, 0x66, 0x00, 0x00, 0x00, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7E, 0x00],
        '`' => [0x30, 0x18, 0x0C, 0x00, 0x00, 0x00, 0x00, 0x00],
        'a' => [0x00, 0x00, 0x3C, 0x06, 0x3E, 0x66, 0x3E, 0x00],
        'b' => [0x60, 0x60, 0x7C, 0x66, 0x66, 0x66, 0x7C, 0x00],
        'c' => [0x00, 0x00, 0x3C, 0x60, 0x60, 0x60, 0x3C, 0x00],
        'd' => [0x06, 0x06, 0x3E, 0x66, 0x66, 0x66, 0x3E, 0x00],
        'e' => [0x00, 0x00, 0x3C, 0x66, 0x7E, 0x60, 0x3C, 0x00],
        'f' => [0x1C, 0x30, 0x7C, 0x30, 0x30, 0x30, 0x30, 0x00],
        'g' => [0x00, 0x00, 0x3E, 0x66, 0x66, 0x3E, 0x06, 0x3C],
        'h' => [0x60, 0x60, 0x7C, 0x66, 0x66, 0x66, 0x66, 0x00],
        'i' => [0x18, 0x00, 0x38, 0x18, 0x18, 0x18, 0x3C, 0x00],
        'j' => [0x0C, 0x00, 0x1C, 0x0C, 0x0C, 0x0C, 0x6C, 0x38],
        'k' => [0x60, 0x60, 0x66, 0x6C, 0x78, 0x6C, 0x66, 0x00],
        'l' => [0x38, 0x18, 0x18, 0x18, 0x18, 0x18, 0x3C, 0x00],
        'm' => [0x00, 0x00, 0x66, 0x7F, 0x7F, 0x6B, 0x63, 0x00],
        'n' => [0x00, 0x00, 0x7C, 0x66, 0x66, 0x66, 0x66, 0x00],
        'o' => [0x00, 0x00, 0x3C, 0x66, 0x66, 0x66, 0x3C, 0x00],
        'p' => [0x00, 0x00, 0x7C, 0x66, 0x66, 0x7C, 0x60, 0x60],
        'q' => [0x00, 0x00, 0x3E, 0x66, 0x66, 0x3E, 0x06, 0x06],
        'r' => [0x00, 0x00, 0x7C, 0x66, 0x60, 0x60, 0x60, 0x00],
        's' => [0x00, 0x00, 0x3E, 0x60, 0x3C, 0x06, 0x7C, 0x00],
        't' => [0x30, 0x30, 0x7C, 0x30, 0x30, 0x30, 0x1C, 0x00],
        'u' => [0x00, 0x00, 0x66, 0x66, 0x66, 0x66, 0x3E, 0x00],
        'v' => [0x00, 0x00, 0x66, 0x66, 0x66, 0x3C, 0x18, 0x00],
        'w' => [0x00, 0x00, 0x63, 0x6B, 0x7F, 0x7F, 0x36, 0x00],
        'x' => [0x00, 0x00, 0x66, 0x3C, 0x18, 0x3C, 0x66, 0x00],
        'y' => [0x00, 0x00, 0x66, 0x66, 0x66, 0x3E, 0x06, 0x3C],
        'z' => [0x00, 0x00, 0x7E, 0x0C, 0x18, 0x30, 0x7E, 0x00],
        '{' => [0x0E, 0x18, 0x18, 0x70, 0x18, 0x18, 0x0E, 0x00],
        '|' => [0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x00],
        '}' => [0x70, 0x18, 0x18, 0x0E, 0x18, 0x18, 0x70, 0x00],
        '~' => [0x76, 0xDC, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x3C, 0x66, 0x0C, 0x18, 0x00, 0x18, 0x00, 0x00],
    }
}
