//! Fast HTML and CSS subresource discovery with URL resolution and deduplication.

use std::collections::{HashMap, HashSet};
use url::Url;

use crate::wire::{ENTRY_CSS, ENTRY_FONT, ENTRY_ICON, ENTRY_JS, FLAG_CSS, FLAG_FONTS, FLAG_ICONS, FLAG_JS};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewportHints {
    pub width: u32,
    pub height: u32,
    pub dpr: f32,
    pub screen_width: u32,
    pub screen_height: u32,
}

impl Default for ViewportHints {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 720,
            dpr: 1.0,
            screen_width: 1280,
            screen_height: 720,
        }
    }
}

/// Parse requester viewport dimensions, screen resolution & DPR from encrypted Page Bundle
/// request headers (`x-stomp-viewport: <w>x<h>;dpr=<dpr>;sw=<sw>;sh=<sh>`, `x-stomp-screen`,
/// `Sec-CH-Viewport-Width`, `Sec-CH-Viewport-Height`, `Sec-CH-DPR`).
pub fn parse_viewport_hints(headers: &[(String, String)]) -> ViewportHints {
    let mut hints = ViewportHints::default();
    let mut explicit_sw = false;
    let mut explicit_sh = false;
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if lower == "x-stomp-viewport" {
            let trimmed = v.trim();
            for part in trimmed.split(';') {
                let p = part.trim();
                if let Some(dpr_str) = p
                    .strip_prefix("dpr=")
                    .or_else(|| p.strip_prefix("DPR="))
                {
                    if let Ok(d) = dpr_str.trim().parse::<f32>() {
                        if d.is_finite() && d > 0.0 && d <= 8.0 {
                            hints.dpr = d;
                        }
                    }
                } else if let Some(sw_str) = p
                    .strip_prefix("sw=")
                    .or_else(|| p.strip_prefix("SW="))
                {
                    if let Ok(sw) = sw_str.trim().parse::<u32>() {
                        if (100..=16384).contains(&sw) {
                            hints.screen_width = sw;
                            explicit_sw = true;
                        }
                    }
                } else if let Some(sh_str) = p
                    .strip_prefix("sh=")
                    .or_else(|| p.strip_prefix("SH="))
                {
                    if let Ok(sh) = sh_str.trim().parse::<u32>() {
                        if (100..=16384).contains(&sh) {
                            hints.screen_height = sh;
                            explicit_sh = true;
                        }
                    }
                } else if let Some((w_str, h_str)) = p.split_once('x').or_else(|| p.split_once('X')) {
                    if let (Ok(w), Ok(h)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) {
                        if (100..=16384).contains(&w) && (100..=16384).contains(&h) {
                            hints.width = w;
                            hints.height = h;
                            if !explicit_sw {
                                hints.screen_width = w;
                            }
                            if !explicit_sh {
                                hints.screen_height = h;
                            }
                        }
                    }
                }
            }
        } else if lower == "x-stomp-screen" {
            if let Some((w_str, h_str)) = v.trim().split_once('x').or_else(|| v.trim().split_once('X')) {
                if let (Ok(sw), Ok(sh)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) {
                    if (100..=16384).contains(&sw) && (100..=16384).contains(&sh) {
                        hints.screen_width = sw;
                        hints.screen_height = sh;
                        explicit_sw = true;
                        explicit_sh = true;
                    }
                }
            }
        } else if lower == "sec-ch-viewport-width" {
            if let Ok(w) = v.trim().parse::<u32>() {
                if (100..=16384).contains(&w) {
                    hints.width = w;
                    if !explicit_sw {
                        hints.screen_width = w;
                    }
                }
            }
        } else if lower == "sec-ch-viewport-height" {
            if let Ok(h) = v.trim().parse::<u32>() {
                if (100..=16384).contains(&h) {
                    hints.height = h;
                    if !explicit_sh {
                        hints.screen_height = h;
                    }
                }
            }
        } else if lower == "sec-ch-dpr" || lower == "dpr" {
            if let Ok(d) = v.trim().parse::<f32>() {
                if d.is_finite() && d > 0.0 && d <= 8.0 {
                    hints.dpr = d;
                }
            }
        }
    }
    hints
}

/// Select the best candidate URL from an HTML `srcset` attribute for `viewport`.
pub fn select_srcset_candidate(srcset: &str, viewport: ViewportHints) -> Option<String> {
    let mut width_candidates: Vec<(f32, String)> = Vec::new();
    let mut density_candidates: Vec<(f32, String)> = Vec::new();

    for raw_item in srcset.split(',') {
        let item = raw_item.trim();
        if item.is_empty() {
            continue;
        }
        let mut parts = item.split_whitespace();
        let Some(url) = parts.next() else {
            continue;
        };
        if url.is_empty() {
            continue;
        }
        if let Some(desc) = parts.next() {
            let lower = desc.to_ascii_lowercase();
            if let Some(w_str) = lower.strip_suffix('w') {
                if let Ok(w) = w_str.parse::<f32>() {
                    if w > 0.0 {
                        width_candidates.push((w, url.to_owned()));
                        continue;
                    }
                }
            } else if let Some(x_str) = lower.strip_suffix('x') {
                if let Ok(x) = x_str.parse::<f32>() {
                    if x > 0.0 {
                        density_candidates.push((x, url.to_owned()));
                        continue;
                    }
                }
            }
        }
        density_candidates.push((1.0, url.to_owned()));
    }

    if !width_candidates.is_empty() {
        width_candidates.sort_by(|a, b| a.0.total_cmp(&b.0));
        let target_w = (viewport.width as f32) * viewport.dpr.max(1.0);
        if let Some((_, url)) = width_candidates.iter().find(|(w, _)| *w >= target_w) {
            return Some(url.clone());
        }
        return width_candidates.last().map(|(_, u)| u.clone());
    }

    if !density_candidates.is_empty() {
        density_candidates.sort_by(|a, b| a.0.total_cmp(&b.0));
        let target_x = viewport.dpr.max(1.0);
        if let Some((_, url)) = density_candidates.iter().find(|(x, _)| *x >= target_x) {
            return Some(url.clone());
        }
        return density_candidates.last().map(|(_, u)| u.clone());
    }

    None
}

fn matches_picture_media(media: &str, viewport: ViewportHints) -> bool {
    let lower = media.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "all" || lower == "screen" {
        return true;
    }
    let vw = viewport.width as f32;
    if let Some(idx) = lower.find("min-width:") {
        let rest = lower[idx + 10..].trim_start();
        let num_end = rest
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(rest.len());
        if let Ok(min_w) = rest[..num_end].parse::<f32>() {
            if vw < min_w {
                return false;
            }
        }
    }
    if let Some(idx) = lower.find("max-width:") {
        let rest = lower[idx + 10..].trim_start();
        let num_end = rest
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(rest.len());
        if let Ok(max_w) = rest[..num_end].parse::<f32>() {
            if vw > max_w {
                return false;
            }
        }
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredResource {
    pub entry_type: u8,
    pub url: String,
}

fn unescape_html_attr(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_owned();
    }
    raw.replace("&amp;", "&")
        .replace("&#38;", "&")
        .replace("&#x26;", "&")
        .replace("&#X26;", "&")
        .replace("&quot;", "\"")
        .replace("&#34;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

fn resolve_http_url(base: &Url, raw: &str) -> Option<String> {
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

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b':'
}

fn find_ascii_case_insensitive(haystack: &[u8], start: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || start + needle.len() > haystack.len() {
        return None;
    }
    let end = haystack.len() - needle.len();
    let mut i = start;
    while i <= end {
        let mut matched = true;
        for (j, &nb) in needle.iter().enumerate() {
            if !haystack[i + j].eq_ignore_ascii_case(&nb) {
                matched = false;
                break;
            }
        }
        if matched {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Parse HTML tag attributes from the slice between `<tagname` and `>`.
fn parse_attributes(slice: &[u8]) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let mut i = 0;
    let len = slice.len();
    while i < len {
        while i < len && (slice[i].is_ascii_whitespace() || slice[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        while i < len && !slice[i].is_ascii_whitespace() && slice[i] != b'=' && slice[i] != b'/' {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = String::from_utf8_lossy(&slice[name_start..i]).to_ascii_lowercase();
        while i < len && slice[i].is_ascii_whitespace() {
            i += 1;
        }
        let value = if i < len && slice[i] == b'=' {
            i += 1;
            while i < len && slice[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (slice[i] == b'"' || slice[i] == b'\'') {
                let quote = slice[i];
                i += 1;
                let val_start = i;
                while i < len && slice[i] != quote {
                    i += 1;
                }
                let val = String::from_utf8_lossy(&slice[val_start..i]).into_owned();
                if i < len {
                    i += 1;
                }
                unescape_html_attr(&val)
            } else {
                let val_start = i;
                while i < len && !slice[i].is_ascii_whitespace() {
                    i += 1;
                }
                let val = String::from_utf8_lossy(&slice[val_start..i]).into_owned();
                unescape_html_attr(&val)
            }
        } else {
            String::new()
        };
        attrs.push((name, value));
    }
    attrs
}

fn find_attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn find_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Discover subresources referenced in an HTML document according to `flags`.
pub fn discover_html_subresources(
    html: &[u8],
    doc_url: &str,
    flags: u8,
    max_items: usize,
) -> Vec<DiscoveredResource> {
    discover_html_subresources_with_viewport(
        html,
        doc_url,
        flags,
        max_items,
        ViewportHints::default(),
    )
}

const DISCOVER_MAX_CANDIDATES: usize = 2048;
const DISCOVER_MAX_EMBEDDED_MEDIA: usize = 16;

fn unescape_json_url(raw: &str) -> String {
    raw.replace("\\/", "/").replace("\\u0026", "&").replace("\\u003d", "=")
}

/// Extract above-the-fold thumbnail/avatar URLs embedded in SSR JSON (e.g.
/// YouTube `ytInitialData`, Google inline data, Reddit media URLs) so they
/// bundle in RTT 1 even when rendered by JS.
pub fn discover_embedded_media_urls(html: &[u8], doc_url: &str, max_urls: usize) -> Vec<String> {
    let Ok(base) = Url::parse(doc_url) else {
        return Vec::new();
    };
    let cap = max_urls.min(DISCOVER_MAX_EMBEDDED_MEDIA);
    if cap == 0 {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(html);
    let prefixes = [
        "https://i.ytimg.com/vi/",
        "https:\\/\\/i.ytimg.com\\/vi\\/",
        "https://i9.ytimg.com/vi/",
        "https:\\/\\/i9.ytimg.com\\/vi\\/",
        "https://yt3.ggpht.com/",
        "https:\\/\\/yt3.ggpht.com\\/",
        "https://www.gstatic.com/images/",
        "https:\\/\\/www.gstatic.com\\/images\\/",
        "https://preview.redd.it/",
        "https:\\/\\/preview.redd.it\\/",
        "https://i.redd.it/",
        "https:\\/\\/i.redd.it\\/",
        "https://styles.redditmedia.com/",
        "https:\\/\\/styles.redditmedia.com\\/",
        "https://www.redditstatic.com/",
        "https:\\/\\/www.redditstatic.com\\/",
    ];
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0usize;
    let bytes = text.as_bytes();
    while pos < bytes.len() && out.len() < cap {
        let Some(rel) = text[pos..].find("https:") else {
            break;
        };
        let abs = pos + rel;
        let slice = &text[abs..];
        if prefixes.iter().any(|p| slice.starts_with(p)) {
            let mut end = 0usize;
            for (idx, ch) in slice.char_indices() {
                if ch == '"' || ch == '\'' || ch == '<' || ch == '>' || ch.is_whitespace() {
                    end = idx;
                    break;
                }
                if idx > 1024 {
                    end = idx;
                    break;
                }
                end = idx + ch.len_utf8();
            }
            let raw = unescape_json_url(&slice[..end]);
            let lower = raw.to_ascii_lowercase();
            if !lower.contains("generate_204")
                && !lower.contains(".js")
                && !lower.contains(".css")
                && !lower.contains(".json")
            {
                if let Some(resolved) = resolve_http_url(&base, &raw) {
                    if seen.insert(resolved.clone()) {
                        out.push(resolved);
                    }
                }
            }
            pos = abs + end.max(6);
        } else {
            pos = abs + 6;
        }
    }
    out
}

/// Discover subresources referenced in an HTML document according to `flags` and requester `viewport`.
pub fn discover_html_subresources_with_viewport(
    html: &[u8],
    doc_url: &str,
    flags: u8,
    max_items: usize,
    viewport: ViewportHints,
) -> Vec<DiscoveredResource> {
    if max_items == 0 {
        return Vec::new();
    }
    let mut base = match Url::parse(doc_url) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    struct Candidate {
        priority: u8,
        order: usize,
        res: DiscoveredResource,
    }
    let candidate_cap = max_items.max(DISCOVER_MAX_CANDIDATES);
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut next_order = 0usize;
    let mut i = 0;
    let len = html.len();

    let push_res = |candidates: &mut Vec<Candidate>,
                    seen: &mut HashMap<String, usize>,
                    next_order: &mut usize,
                    priority: u8,
                    entry_type: u8,
                    url: String| {
        if let Some(&idx) = seen.get(&url) {
            if priority < candidates[idx].priority {
                candidates[idx].priority = priority;
                candidates[idx].res.entry_type = entry_type;
            }
            return;
        }
        if candidates.len() >= candidate_cap {
            return;
        }
        let idx = candidates.len();
        seen.insert(url.clone(), idx);
        let order = *next_order;
        *next_order += 1;
        candidates.push(Candidate {
            priority,
            order,
            res: DiscoveredResource { entry_type, url },
        });
    };

    while i < len {
        let Some(rel_lt) = html[i..].iter().position(|&b| b == b'<') else {
            break;
        };
        i += rel_lt;

        // Skip HTML comments <!-- ... -->
        if i + 4 <= len && &html[i..i + 4] == b"<!--" {
            if let Some(end) = find_ascii_case_insensitive(html, i + 4, b"-->") {
                i = end + 3;
            } else {
                break;
            }
            continue;
        }

        // Skip closing tags, doctype, processing instructions
        if i + 1 >= len || html[i + 1] == b'/' || html[i + 1] == b'!' || html[i + 1] == b'?' {
            i += 1;
            continue;
        }

        let name_start = i + 1;
        let mut name_end = name_start;
        while name_end < len && is_ident_byte(html[name_end]) {
            name_end += 1;
        }
        if name_end == name_start {
            i += 1;
            continue;
        }

        let tag_end = match find_tag_end(html, name_end) {
            Some(pos) => pos,
            None => break,
        };
        let tag_name = String::from_utf8_lossy(&html[name_start..name_end]).to_ascii_lowercase();
        let attr_slice = &html[name_end..tag_end];
        i = tag_end + 1;

        match tag_name.as_str() {
            "base" => {
                let attrs = parse_attributes(attr_slice);
                if let Some(href) = find_attr(&attrs, "href") {
                    if let Ok(new_base) = base.join(href.trim()) {
                        if matches!(new_base.scheme(), "http" | "https") {
                            base = new_base;
                        }
                    }
                }
            }
            "link" => {
                let attrs = parse_attributes(attr_slice);
                let rel = find_attr(&attrs, "rel").unwrap_or("").to_ascii_lowercase();
                let href = find_attr(&attrs, "href").unwrap_or("");
                if href.is_empty() {
                    continue;
                }
                let rel_tokens: Vec<&str> = rel.split_whitespace().collect();
                let mut entry_type = None;
                let mut prio = 3u8;
                if rel_tokens.contains(&"stylesheet") {
                    if (flags & FLAG_CSS) != 0 {
                        entry_type = Some(ENTRY_CSS);
                        prio = 0;
                    }
                } else if rel_tokens.contains(&"icon")
                    || rel_tokens.contains(&"apple-touch-icon")
                    || rel_tokens.contains(&"apple-touch-icon-precomposed")
                {
                    if (flags & FLAG_ICONS) != 0 {
                        entry_type = Some(ENTRY_ICON);
                        prio = 1;
                    }
                } else if rel_tokens.contains(&"preload") || rel_tokens.contains(&"modulepreload") {
                    // Notice: rel="prefetch" is intentionally excluded from 1-RTT critical bundling.
                    let as_attr = find_attr(&attrs, "as").unwrap_or("").to_ascii_lowercase();
                    if rel_tokens.contains(&"modulepreload") || as_attr == "script" {
                        if (flags & FLAG_JS) != 0 {
                            entry_type = Some(ENTRY_JS);
                            prio = 3;
                        }
                    } else if as_attr == "style" && (flags & FLAG_CSS) != 0 {
                        entry_type = Some(ENTRY_CSS);
                        prio = 0;
                    } else if as_attr == "font" && (flags & FLAG_FONTS) != 0 {
                        entry_type = Some(ENTRY_FONT);
                        prio = 0;
                    } else if as_attr == "image" && (flags & FLAG_ICONS) != 0 {
                        entry_type = Some(ENTRY_ICON);
                        prio = 1;
                    }
                }
                if let Some(et) = entry_type {
                    if let Some(resolved) = resolve_http_url(&base, href) {
                        push_res(&mut candidates, &mut seen, &mut next_order, prio, et, resolved);
                    }
                }
            }
            "script" => {
                let attrs = parse_attributes(attr_slice);
                if (flags & FLAG_JS) != 0 {
                    if let Some(src) = find_attr(&attrs, "src") {
                        let script_type = find_attr(&attrs, "type").unwrap_or("").to_ascii_lowercase();
                        let executable = script_type.is_empty()
                            || script_type == "module"
                            || script_type.contains("javascript")
                            || script_type.contains("ecmascript");
                        if executable {
                            if let Some(resolved) = resolve_http_url(&base, src) {
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    2,
                                    ENTRY_JS,
                                    resolved,
                                );
                            }
                        }
                    }
                }
                // Skip raw script body until </script>
                if let Some(close) = find_ascii_case_insensitive(html, i, b"</script") {
                    if let Some(gt) = find_tag_end(html, close + 8) {
                        i = gt + 1;
                    } else {
                        break;
                    }
                }
            }
            "style" => {
                if let Some(close) = find_ascii_case_insensitive(html, i, b"</style") {
                    if (flags & (FLAG_CSS | FLAG_FONTS | FLAG_ICONS)) != 0 {
                        let css_slice = &html[i..close];
                        let css_sub = discover_css_subresources(
                            css_slice,
                            base.as_str(),
                            flags,
                            candidate_cap,
                        );
                        for r in css_sub {
                            let prio = if r.entry_type == ENTRY_ICON { 1 } else { 0 };
                            push_res(
                                &mut candidates,
                                &mut seen,
                                &mut next_order,
                                prio,
                                r.entry_type,
                                r.url,
                            );
                        }
                    }
                    if let Some(gt) = find_tag_end(html, close + 7) {
                        i = gt + 1;
                    } else {
                        break;
                    }
                }
            }
            "source" => {
                if (flags & FLAG_ICONS) != 0 {
                    let attrs = parse_attributes(attr_slice);
                    if let Some(srcset) = find_attr(&attrs, "srcset") {
                        let media = find_attr(&attrs, "media").unwrap_or("");
                        if matches_picture_media(media, viewport) {
                            if let Some(chosen) = select_srcset_candidate(srcset, viewport) {
                                if let Some(resolved) = resolve_http_url(&base, &chosen) {
                                    push_res(
                                        &mut candidates,
                                        &mut seen,
                                        &mut next_order,
                                        1,
                                        ENTRY_ICON,
                                        resolved,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            "img" => {
                if (flags & FLAG_ICONS) != 0 {
                    let attrs = parse_attributes(attr_slice);
                    let loading = find_attr(&attrs, "loading").unwrap_or("").to_ascii_lowercase();
                    // Skip generic below-the-fold lazy images on `src`, while still eagerly
                    // discovering `data-src` / `data-lazy-src` for instant ad/hero hydration.
                    if loading != "lazy" {
                        let chosen = find_attr(&attrs, "srcset")
                            .and_then(|ss| select_srcset_candidate(ss, viewport))
                            .or_else(|| find_attr(&attrs, "src").map(|s| s.to_owned()));
                        if let Some(src) = chosen {
                            if let Some(resolved) = resolve_http_url(&base, &src) {
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    1,
                                    ENTRY_ICON,
                                    resolved,
                                );
                            }
                        }
                    }
                    for lazy_attr in ["data-src", "data-lazy-src"] {
                        if let Some(src) = find_attr(&attrs, lazy_attr) {
                            if let Some(resolved) = resolve_http_url(&base, src) {
                                push_res(
                                    &mut candidates,
                                    &mut seen,
                                    &mut next_order,
                                    1,
                                    ENTRY_ICON,
                                    resolved,
                                );
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if (flags & FLAG_ICONS) != 0 {
        for media_url in discover_embedded_media_urls(html, base.as_str(), DISCOVER_MAX_EMBEDDED_MEDIA) {
            push_res(
                &mut candidates,
                &mut seen,
                &mut next_order,
                1,
                ENTRY_ICON,
                media_url,
            );
        }
    }

    candidates.sort_by_key(|c| (c.priority, c.order));
    candidates.truncate(max_items);
    candidates.into_iter().map(|c| c.res).collect()
}

fn strip_css_comments(css: &str) -> String {
    let bytes = css.as_bytes();
    let mut out = Vec::<u8>::with_capacity(bytes.len());
    let mut i = 0;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            out.push(b);
            if b == b'\\' && i + 1 < bytes.len() {
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = b;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(b' ');
            continue;
        }
        out.push(b);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Extract the URL argument from `url(...)` starting at `start` (pointing just after `url(`).
/// Returns `(extracted_url, next_index_after_close_paren)`.
fn extract_css_url_arg(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    let mut i = start;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b'"' || bytes[i] == b'\'' {
        let q = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != q {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
            } else {
                i += 1;
            }
        }
        let val = s[val_start..i].to_owned();
        while i < bytes.len() && bytes[i] != b')' {
            i += 1;
        }
        Some((val, (i + 1).min(bytes.len())))
    } else {
        let val_start = i;
        while i < bytes.len() && bytes[i] != b')' {
            i += 1;
        }
        let val = s[val_start..i].trim().to_owned();
        Some((val, (i + 1).min(bytes.len())))
    }
}

fn classify_css_url_asset(resolved_url: &str, flags: u8) -> Option<u8> {
    let path = resolved_url
        .split(['?', '#'])
        .next()
        .unwrap_or(resolved_url)
        .to_ascii_lowercase();
    if path.ends_with(".woff2")
        || path.ends_with(".woff")
        || path.ends_with(".ttf")
        || path.ends_with(".otf")
    {
        return ((flags & FLAG_FONTS) != 0).then_some(ENTRY_FONT);
    }
    if path.ends_with(".svg")
        || path.ends_with(".png")
        || path.ends_with(".webp")
        || path.ends_with(".jpg")
        || path.ends_with(".jpeg")
        || path.ends_with(".gif")
        || path.ends_with(".ico")
        || path.ends_with(".avif")
    {
        return ((flags & FLAG_ICONS) != 0).then_some(ENTRY_ICON);
    }
    None
}

/// Discover `@import` stylesheets, `@font-face` `url(...)` fonts, and critical CSS `url(...)` icons/images.
pub fn discover_css_subresources(
    css_bytes: &[u8],
    css_url: &str,
    flags: u8,
    max_items: usize,
) -> Vec<DiscoveredResource> {
    let base = match Url::parse(css_url) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let text = String::from_utf8_lossy(css_bytes);
    let clean = strip_css_comments(&text);
    let bytes = clean.as_bytes();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0;

    let push_res = |out: &mut Vec<DiscoveredResource>,
                    seen: &mut HashSet<String>,
                    entry_type: u8,
                    url: String| {
        if out.len() < max_items && seen.insert(url.clone()) {
            out.push(DiscoveredResource { entry_type, url });
        }
    };

    while i < bytes.len() && out.len() < max_items {
        // Skip quoted strings outside url(...) so e.g. content: "url(a.png)" is not mistaken for an asset.
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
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
        if bytes[i] == b'@' {
            let rest = &clean[i + 1..];
            let lower_prefix: String = rest
                .bytes()
                .take(16)
                .map(|b| (b as char).to_ascii_lowercase())
                .collect();

            if lower_prefix.starts_with("import")
                && rest
                    .as_bytes()
                    .get(6)
                    .map_or(false, |b| b.is_ascii_whitespace() || *b == b'"' || *b == b'\'')
            {
                let mut j = i + 7;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let mut raw_url = None;
                if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                    let q = bytes[j];
                    j += 1;
                    let start = j;
                    while j < bytes.len() && bytes[j] != q {
                        j += 1;
                    }
                    raw_url = Some(clean[start..j].to_owned());
                    if j < bytes.len() {
                        j += 1;
                    }
                } else if j + 4 <= bytes.len()
                    && bytes[j..j + 4].eq_ignore_ascii_case(b"url(")
                {
                    if let Some((u, next_j)) = extract_css_url_arg(&clean, j + 4) {
                        raw_url = Some(u);
                        j = next_j;
                    }
                }
                if (flags & FLAG_CSS) != 0 {
                    if let Some(u) = raw_url {
                        if let Some(resolved) = resolve_http_url(&base, &u) {
                            push_res(&mut out, &mut seen, ENTRY_CSS, resolved);
                        }
                    }
                }
                i = j;
                continue;
            } else if lower_prefix.starts_with("font-face")
                && rest
                    .as_bytes()
                    .get(9)
                    .map_or(false, |b| b.is_ascii_whitespace() || *b == b'{')
            {
                // Find the matching `{ ... }` block of `@font-face`
                if let Some(open_rel) = clean[i + 10..].find('{') {
                    let block_start = i + 10 + open_rel + 1;
                    let mut depth = 1usize;
                    let mut j = block_start;
                    while j < bytes.len() && depth > 0 {
                        if bytes[j] == b'{' {
                            depth += 1;
                        } else if bytes[j] == b'}' {
                            depth -= 1;
                        }
                        j += 1;
                    }
                    let block_end = j.saturating_sub(1);
                    if (flags & FLAG_FONTS) != 0 && block_end > block_start {
                        let block = &clean[block_start..block_end];
                        let block_bytes = block.as_bytes();
                        let mut k = 0;
                        let mut woff2_urls: Vec<String> = Vec::new();
                        let mut other_urls: Vec<String> = Vec::new();
                        while k + 4 <= block_bytes.len() {
                            if block_bytes[k..k + 4].eq_ignore_ascii_case(b"url(") {
                                if let Some((u, next_k)) = extract_css_url_arg(block, k + 4) {
                                    if let Some(resolved) = resolve_http_url(&base, &u) {
                                        let path = resolved
                                            .split(['?', '#'])
                                            .next()
                                            .unwrap_or(&resolved)
                                            .to_ascii_lowercase();
                                        // Skip legacy IE .eot and iOS .svg font fallbacks.
                                        if !path.ends_with(".eot") && !path.ends_with(".svg") {
                                            if path.ends_with(".woff2") {
                                                woff2_urls.push(resolved);
                                            } else {
                                                other_urls.push(resolved);
                                            }
                                        }
                                    }
                                    k = next_k;
                                    continue;
                                }
                            }
                            k += 1;
                        }
                        let chosen = if !woff2_urls.is_empty() {
                            woff2_urls
                        } else {
                            other_urls
                        };
                        for resolved in chosen {
                            if out.len() >= max_items {
                                break;
                            }
                            push_res(&mut out, &mut seen, ENTRY_FONT, resolved);
                        }
                    }
                    i = j;
                    continue;
                }
            }
        } else if (flags & (FLAG_ICONS | FLAG_FONTS)) != 0
            && i + 4 <= bytes.len()
            && bytes[i..i + 4].eq_ignore_ascii_case(b"url(")
            && (i == 0
                || !(bytes[i - 1].is_ascii_alphanumeric()
                    || bytes[i - 1] == b'-'
                    || bytes[i - 1] == b'_'))
        {
            if let Some((u, next_i)) = extract_css_url_arg(&clean, i + 4) {
                if let Some(resolved) = resolve_http_url(&base, &u) {
                    if let Some(et) = classify_css_url_asset(&resolved, flags) {
                        push_res(&mut out, &mut seen, et, resolved);
                    }
                }
                i = next_i;
                continue;
            }
        }
        i += 1;
    }

    out
}
