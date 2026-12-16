use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use crate::net::percent_encode_query;

pub const DEFAULT_WISP_URL: &str = "wss://stomp.fracit.al/pipe/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bookmark {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StompDesktopSettings {
    pub search_engine: String,
    pub codec: String,
    pub transport: String,
    pub carrier: String,
    pub render_engine: String,
    pub theme: String,
    pub shields_enabled: bool,
    pub wisp_url: String,
    pub bookmarks: Vec<Bookmark>,
    pub history: Vec<HistoryEntry>,
}

impl Default for StompDesktopSettings {
    fn default() -> Self {
        Self {
            search_engine: "duckduckgo".to_string(),
            codec: "xor".to_string(),
            transport: "epoxy".to_string(),
            carrier: "webtransport".to_string(),
            render_engine: "worker".to_string(),
            theme: "default".to_string(),
            shields_enabled: true,
            wisp_url: DEFAULT_WISP_URL.to_string(),
            bookmarks: Vec::new(),
            history: Vec::new(),
        }
    }
}

impl StompDesktopSettings {
    pub fn config_path() -> PathBuf {
        if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join("stomp")
                    .join("desktop-settings.json");
            }
        }
        if let Ok(home) = env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join(".config")
                    .join("stomp")
                    .join("desktop-settings.json");
            }
        }
        PathBuf::from("/tmp/stomp-desktop-settings.json")
    }

    pub fn load() -> Self {
        Self::load_from_path(&Self::config_path())
    }

    pub fn load_from_path(path: &Path) -> Self {
        let Ok(raw) = fs::read_to_string(path) else {
            return Self::default();
        };
        Self::from_json(&raw).unwrap_or_default()
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_to_path(&Self::config_path())
    }

    pub fn save_to_path(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create config dir {:?}: {}", parent, e))?;
        }
        let json = self.to_json();
        fs::write(path, json)
            .map_err(|e| format!("Failed to write settings {:?}: {}", path, e))
    }

    pub fn search_url(&self, query: &str) -> String {
        let encoded = percent_encode_query(query.trim());
        match self.search_engine.as_str() {
            "google" => format!("https://www.google.com/search?q={}", encoded),
            "bing" => format!("https://www.bing.com/search?q={}", encoded),
            "brave" => format!("https://search.brave.com/search?q={}", encoded),
            _ => format!("https://duckduckgo.com/html/?q={}", encoded),
        }
    }

    pub fn set_search_engine(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "duckduckgo" | "google" | "bing" | "brave") {
            if self.search_engine != norm {
                self.search_engine = norm;
                return true;
            }
        }
        false
    }

    pub fn set_codec(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "xor" | "plain" | "aes") {
            if self.codec != norm {
                self.codec = norm;
                return true;
            }
        }
        false
    }

    pub fn set_transport(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "epoxy" | "libcurl") {
            if self.transport != norm {
                self.transport = norm;
                return true;
            }
        }
        false
    }

    pub fn set_carrier(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "webtransport" | "websocket") {
            if self.carrier != norm {
                self.carrier = norm;
                return true;
            }
        }
        false
    }

    pub fn set_render_engine(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "worker" | "iframe") {
            if self.render_engine != norm {
                self.render_engine = norm;
                return true;
            }
        }
        false
    }

    pub fn set_theme(&mut self, val: &str) -> bool {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "default" | "light" | "midnight" | "classic") {
            if self.theme != norm {
                self.theme = norm;
                return true;
            }
        }
        false
    }

    pub fn set_wisp_url(&mut self, val: &str) -> bool {
        let trimmed = val.trim();
        if !trimmed.is_empty() && self.wisp_url != trimmed {
            self.wisp_url = trimmed.to_string();
            return true;
        }
        false
    }

    pub fn is_bookmarked(&self, url: &str) -> bool {
        self.bookmarks.iter().any(|b| b.url == url)
    }

    pub fn toggle_bookmark(&mut self, title: &str, url: &str) -> bool {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() {
            return false;
        }
        if let Some(pos) = self.bookmarks.iter().position(|b| b.url == trimmed_url) {
            self.bookmarks.remove(pos);
            false
        } else {
            let clean_title = if title.trim().is_empty() {
                trimmed_url.to_string()
            } else {
                title.trim().to_string()
            };
            self.bookmarks.push(Bookmark {
                title: clean_title,
                url: trimmed_url.to_string(),
            });
            true
        }
    }

    pub fn remove_bookmark(&mut self, url: &str) -> bool {
        let before = self.bookmarks.len();
        self.bookmarks.retain(|b| b.url != url);
        self.bookmarks.len() != before
    }

    pub fn record_history(&mut self, title: &str, url: &str) {
        let trimmed_url = url.trim();
        if trimmed_url.is_empty() || trimmed_url.starts_with("stomp://") {
            return;
        }
        let clean_title = if title.trim().is_empty() {
            trimmed_url.to_string()
        } else {
            title.trim().to_string()
        };
        if let Some(last) = self.history.first() {
            if last.url == trimmed_url {
                return;
            }
        }
        self.history.insert(
            0,
            HistoryEntry {
                title: clean_title,
                url: trimmed_url.to_string(),
            },
        );
        if self.history.len() > 100 {
            self.history.truncate(100);
        }
    }

    pub fn to_json(&self) -> String {
        let mut out = String::from("{\n");
        out.push_str(&format!(
            "  \"search_engine\": {},\n",
            json_escape(&self.search_engine)
        ));
        out.push_str(&format!("  \"codec\": {},\n", json_escape(&self.codec)));
        out.push_str(&format!(
            "  \"transport\": {},\n",
            json_escape(&self.transport)
        ));
        out.push_str(&format!(
            "  \"carrier\": {},\n",
            json_escape(&self.carrier)
        ));
        out.push_str(&format!(
            "  \"render_engine\": {},\n",
            json_escape(&self.render_engine)
        ));
        out.push_str(&format!("  \"theme\": {},\n", json_escape(&self.theme)));
        out.push_str(&format!(
            "  \"shields_enabled\": {},\n",
            if self.shields_enabled {
                "true"
            } else {
                "false"
            }
        ));
        out.push_str(&format!(
            "  \"wisp_url\": {},\n",
            json_escape(&self.wisp_url)
        ));

        out.push_str("  \"bookmarks\": [");
        for (i, bm) in self.bookmarks.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&format!(
                "\n    {{ \"title\": {}, \"url\": {} }}",
                json_escape(&bm.title),
                json_escape(&bm.url)
            ));
        }
        if !self.bookmarks.is_empty() {
            out.push_str("\n  ");
        }
        out.push_str("],\n");

        out.push_str("  \"history\": [");
        for (i, h) in self.history.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&format!(
                "\n    {{ \"title\": {}, \"url\": {} }}",
                json_escape(&h.title),
                json_escape(&h.url)
            ));
        }
        if !self.history.is_empty() {
            out.push_str("\n  ");
        }
        out.push_str("]\n}\n");
        out
    }

    pub fn from_json(raw: &str) -> Option<Self> {
        let val = parse_json(raw)?;
        let obj = val.as_object()?;
        let mut settings = Self::default();

        if let Some(s) = obj.get("search_engine").and_then(|v| v.as_str()) {
            settings.set_search_engine(s);
        }
        if let Some(s) = obj.get("codec").and_then(|v| v.as_str()) {
            settings.set_codec(s);
        }
        if let Some(s) = obj.get("transport").and_then(|v| v.as_str()) {
            settings.set_transport(s);
        }
        if let Some(s) = obj.get("carrier").and_then(|v| v.as_str()) {
            settings.set_carrier(s);
        }
        if let Some(s) = obj.get("render_engine").and_then(|v| v.as_str()) {
            settings.set_render_engine(s);
        }
        if let Some(s) = obj.get("theme").and_then(|v| v.as_str()) {
            settings.set_theme(s);
        }
        if let Some(b) = obj.get("shields_enabled").and_then(|v| v.as_bool()) {
            settings.shields_enabled = b;
        }
        if let Some(s) = obj.get("wisp_url").and_then(|v| v.as_str()) {
            settings.set_wisp_url(s);
        }
        if let Some(arr) = obj.get("bookmarks").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(map) = item.as_object() {
                    let title = map
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let url = map
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !url.is_empty() {
                        settings.bookmarks.push(Bookmark { title, url });
                    }
                }
            }
        }
        if let Some(arr) = obj.get("history").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(map) = item.as_object() {
                    let title = map
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let url = map
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !url.is_empty() {
                        settings.history.push(HistoryEntry { title, url });
                    }
                }
            }
        }

        Some(settings)
    }
}

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Minimal pure-Rust JSON value for settings and GitHub API responses.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(HashMap<String, JsonValue>),
}

impl JsonValue {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            JsonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub(crate) fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            JsonValue::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    pub(crate) fn as_object(&self) -> Option<&HashMap<String, JsonValue>> {
        match self {
            JsonValue::Object(m) => Some(m),
            _ => None,
        }
    }
}

pub(crate) fn parse_json(src: &str) -> Option<JsonValue> {
    let mut parser = JsonParser { src, pos: 0 };
    parser.skip_ws();
    let val = parser.parse_value()?;
    parser.skip_ws();
    Some(val)
}

struct JsonParser<'a> {
    src: &'a str,
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn remaining(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn peek(&self) -> Option<char> {
        self.remaining().chars().next()
    }

    fn next_char(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.pos += ch.len_utf8();
        Some(ch)
    }

    fn skip_ws(&mut self) {
        while let Some(ch) = self.peek() {
            if ch.is_ascii_whitespace() {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> Option<JsonValue> {
        self.skip_ws();
        match self.peek()? {
            '"' => self.parse_string().map(JsonValue::String),
            '{' => self.parse_object(),
            '[' => self.parse_array(),
            't' => {
                if self.remaining().starts_with("true") {
                    self.pos += 4;
                    Some(JsonValue::Bool(true))
                } else {
                    None
                }
            }
            'f' => {
                if self.remaining().starts_with("false") {
                    self.pos += 5;
                    Some(JsonValue::Bool(false))
                } else {
                    None
                }
            }
            'n' => {
                if self.remaining().starts_with("null") {
                    self.pos += 4;
                    Some(JsonValue::Null)
                } else {
                    None
                }
            }
            '-' | '0'..='9' => self.parse_number(),
            _ => None,
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.next_char()? != '"' {
            return None;
        }
        let mut out = String::new();
        while let Some(ch) = self.next_char() {
            match ch {
                '"' => return Some(out),
                '\\' => {
                    let esc = self.next_char()?;
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{0008}'),
                        'f' => out.push('\u{000C}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            if self.remaining().len() < 4 {
                                return None;
                            }
                            let hex = &self.remaining()[..4];
                            let code = u32::from_str_radix(hex, 16).ok()?;
                            self.pos += 4;
                            if let Some(c) = char::from_u32(code) {
                                out.push(c);
                            }
                        }
                        other => out.push(other),
                    }
                }
                other => out.push(other),
            }
        }
        None
    }

    fn parse_number(&mut self) -> Option<JsonValue> {
        let start = self.pos;
        if self.peek() == Some('-') {
            self.pos += 1;
        }
        while let Some(ch) = self.peek() {
            if ch.is_ascii_digit() || matches!(ch, '.' | 'e' | 'E' | '+' | '-') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let num = self.src[start..self.pos].parse::<f64>().ok()?;
        Some(JsonValue::Number(num))
    }

    fn parse_array(&mut self) -> Option<JsonValue> {
        if self.next_char()? != '[' {
            return None;
        }
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(']') {
            self.pos += 1;
            return Some(JsonValue::Array(items));
        }
        loop {
            let val = self.parse_value()?;
            items.push(val);
            self.skip_ws();
            match self.next_char()? {
                ',' => continue,
                ']' => return Some(JsonValue::Array(items)),
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self) -> Option<JsonValue> {
        if self.next_char()? != '{' {
            return None;
        }
        let mut map = HashMap::new();
        self.skip_ws();
        if self.peek() == Some('}') {
            self.pos += 1;
            return Some(JsonValue::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.next_char()? != ':' {
                return None;
            }
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.next_char()? {
                ',' => continue,
                '}' => return Some(JsonValue::Object(map)),
                _ => return None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_json_roundtrip_and_persistence() {
        let mut s = StompDesktopSettings::default();
        assert!(s.set_search_engine("brave"));
        assert!(s.set_codec("aes"));
        assert!(s.set_transport("libcurl"));
        assert!(s.set_carrier("websocket"));
        assert!(s.set_render_engine("iframe"));
        assert!(s.set_theme("midnight"));
        s.shields_enabled = false;
        assert!(s.set_wisp_url("wss://example.com/pipe/"));
        assert!(s.toggle_bookmark("Example \"Site\"", "https://example.com/?a=1&b=2"));
        s.record_history("Docs", "https://docs.example.com/");

        let json = s.to_json();
        let decoded = StompDesktopSettings::from_json(&json).expect("valid settings json");
        assert_eq!(decoded, s);

        let tmp = std::env::temp_dir().join(format!(
            "stomp-desktop-settings-test-{}.json",
            std::process::id()
        ));
        s.save_to_path(&tmp).expect("save settings");
        let loaded = StompDesktopSettings::load_from_path(&tmp);
        let _ = fs::remove_file(&tmp);
        assert_eq!(loaded, s);
    }

    #[test]
    fn search_urls_match_configured_engine() {
        let mut s = StompDesktopSettings::default();
        assert_eq!(s.search_url("rust lang"), "https://duckduckgo.com/html/?q=rust+lang");
        s.set_search_engine("google");
        assert_eq!(s.search_url("rust lang"), "https://www.google.com/search?q=rust+lang");
        s.set_search_engine("bing");
        assert_eq!(s.search_url("rust lang"), "https://www.bing.com/search?q=rust+lang");
        s.set_search_engine("brave");
        assert_eq!(s.search_url("rust lang"), "https://search.brave.com/search?q=rust+lang");
    }
}
