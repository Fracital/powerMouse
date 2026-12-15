use std::collections::HashMap;
use std::fs;
use std::sync::{Mutex, OnceLock};

use fontdue::{Font, FontSettings};

#[derive(Clone)]
pub struct CachedGlyph {
    pub width: usize,
    pub height: usize,
    pub xmin: i32,
    pub ymin: i32,
    pub advance_width: f32,
    pub bitmap: Vec<u8>,
}

pub struct FontEngine {
    regular: Option<Font>,
    bold: Option<Font>,
    cache: Mutex<HashMap<(char, bool, u32), CachedGlyph>>,
}

const REGULAR_CANDIDATES: &[&str] = &[
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/quicksand/Quicksand-Medium.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "C:\\Windows\\Fonts\\segoeui.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
];

const BOLD_CANDIDATES: &[&str] = &[
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/quicksand/Quicksand-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "C:\\Windows\\Fonts\\segoeuib.ttf",
    "C:\\Windows\\Fonts\\arialbd.ttf",
];

fn load_first_font(paths: &[&str]) -> Option<Font> {
    for path in paths {
        if let Ok(bytes) = fs::read(path) {
            if let Ok(font) = Font::from_bytes(bytes, FontSettings::default()) {
                return Some(font);
            }
        }
    }
    None
}

static GLOBAL_FONT_ENGINE: OnceLock<FontEngine> = OnceLock::new();

pub fn global_fonts() -> &'static FontEngine {
    GLOBAL_FONT_ENGINE.get_or_init(|| {
        let regular = load_first_font(REGULAR_CANDIDATES);
        let bold = load_first_font(BOLD_CANDIDATES);
        FontEngine {
            regular,
            bold,
            cache: Mutex::new(HashMap::with_capacity(512)),
        }
    })
}

impl FontEngine {
    pub fn has_truetype(&self) -> bool {
        self.regular.is_some()
    }

    fn font_for(&self, bold: bool) -> Option<&Font> {
        if bold {
            self.bold.as_ref().or(self.regular.as_ref())
        } else {
            self.regular.as_ref()
        }
    }

    /// Returns `(ascent, descent)` in pixels for the given font size.
    pub fn vertical_metrics(&self, font_size: f32, bold: bool) -> (f32, f32) {
        if let Some(font) = self.font_for(bold) {
            if let Some(lm) = font.horizontal_line_metrics(font_size) {
                return (lm.ascent, lm.descent.abs());
            }
        }
        (font_size * 0.8, font_size * 0.2)
    }

    pub fn measure_text(&self, text: &str, font_size: f32, bold: bool, letter_spacing: f32) -> f32 {
        let Some(font) = self.font_for(bold) else {
            return text.chars().count() as f32 * (8.0 * (font_size / 16.0) + letter_spacing);
        };
        let mut width = 0.0f32;
        let mut prev: Option<char> = None;
        for ch in text.chars() {
            if let Some(p) = prev {
                if let Some(kern) = font.horizontal_kern(p, ch, font_size) {
                    width += kern;
                }
            }
            let m = font.metrics(ch, font_size);
            width += m.advance_width + letter_spacing;
            prev = Some(ch);
        }
        width.max(0.0)
    }

    pub fn kern(&self, prev: char, next: char, font_size: f32, bold: bool) -> f32 {
        self.font_for(bold)
            .and_then(|f| f.horizontal_kern(prev, next, font_size))
            .unwrap_or(0.0)
    }

    pub fn rasterize(&self, ch: char, font_size: f32, bold: bool) -> Option<CachedGlyph> {
        let font = self.font_for(bold)?;
        let size_key = (font_size * 10.0).round().clamp(40.0, 2000.0) as u32;
        let key = (ch, bold, size_key);

        if let Ok(guard) = self.cache.lock() {
            if let Some(hit) = guard.get(&key) {
                return Some(hit.clone());
            }
        }

        let (metrics, bitmap) = font.rasterize(ch, font_size);
        let glyph = CachedGlyph {
            width: metrics.width,
            height: metrics.height,
            xmin: metrics.xmin,
            ymin: metrics.ymin,
            advance_width: metrics.advance_width,
            bitmap,
        };

        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() > 8192 {
                guard.clear();
            }
            guard.insert(key, glyph.clone());
        }
        Some(glyph)
    }
}
