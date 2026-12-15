use std::process::Command;

#[derive(Debug, Clone)]
pub struct FetchedResource {
    pub final_url: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

/// Returns true if `url` is an HTTP or HTTPS URL.
pub fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// Normalizes user-entered address bar text into a navigable URL.
pub fn normalize_user_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("stomp://")
        || lower.starts_with("file://")
        || lower.starts_with("about:")
    {
        return trimmed.to_string();
    }
    if !trimmed.contains(char::is_whitespace)
        && (trimmed.contains('.') || trimmed.starts_with("localhost"))
    {
        if trimmed.starts_with("localhost") || trimmed.starts_with("127.0.0.1") {
            return format!("http://{}", trimmed);
        }
        return format!("https://{}", trimmed);
    }
    let encoded = percent_encode_query(trimmed);
    format!("https://duckduckgo.com/html/?q={}", encoded)
}

fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            other => {
                out.push_str(&format!("%{:02X}", other));
            }
        }
    }
    out
}

/// Fetches a remote HTTP/HTTPS URL via `curl` with redirect and gzip/deflate support.
pub fn fetch_bytes(url: &str) -> Result<FetchedResource, String> {
    if !is_http_url(url) {
        return Err(format!("Unsupported URL scheme: {}", url));
    }

    const SENTINEL: &str = "\n__STOMP_META__:";
    let write_out = format!("{}%{{url_effective}}\t%{{content_type}}", SENTINEL);

    let output = Command::new("curl")
        .args([
            "-sS",
            "-L",
            "--compressed",
            "--max-time",
            "15",
            "--max-redirs",
            "8",
            "-A",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 StompDesktop/0.1",
            "-w",
            &write_out,
            url,
        ])
        .output()
        .map_err(|e| format!("Failed to invoke curl for {}: {}", url, e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!(
            "HTTP fetch failed for {} (exit {:?}): {}",
            url,
            output.status.code(),
            stderr
        ));
    }

    let raw = output.stdout;
    let sentinel_bytes = SENTINEL.as_bytes();
    if let Some(pos) = rfind_subslice(&raw, sentinel_bytes) {
        let body = raw[..pos].to_vec();
        let meta = String::from_utf8_lossy(&raw[pos + sentinel_bytes.len()..]);
        let mut parts = meta.splitn(2, '\t');
        let final_url = parts
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(url)
            .to_string();
        let content_type = parts.next().unwrap_or("").trim().to_string();
        Ok(FetchedResource {
            final_url,
            content_type,
            body,
        })
    } else {
        Ok(FetchedResource {
            final_url: url.to_string(),
            content_type: String::new(),
            body: raw,
        })
    }
}

pub fn fetch_text(url: &str) -> Result<(String, String), String> {
    let res = fetch_bytes(url)?;
    let text = String::from_utf8_lossy(&res.body).into_owned();
    Ok((res.final_url, text))
}

fn rfind_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    (0..=haystack.len() - needle.len())
        .rev()
        .find(|&i| &haystack[i..i + needle.len()] == needle)
}

/// Resolves a relative, root-relative, protocol-relative, or absolute URL against `base_url`.
pub fn resolve_url(base_url: &str, href: &str) -> String {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return base_url.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("stomp://")
        || lower.starts_with("file://")
        || lower.starts_with("about:")
    {
        return trimmed.to_string();
    }

    let Some((scheme, rest)) = base_url.split_once("://") else {
        return trimmed.to_string();
    };

    if trimmed.starts_with("//") {
        return format!("{}:{}", scheme, trimmed);
    }

    let (authority, base_path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };

    let base_path = base_path_and_query
        .split(['?', '#'])
        .next()
        .unwrap_or("/");

    if trimmed.starts_with('/') {
        return format!("{}://{}{}", scheme, authority, trimmed);
    }

    if trimmed.starts_with('#') {
        let base_no_frag = base_url.split('#').next().unwrap_or(base_url);
        return format!("{}{}", base_no_frag, trimmed);
    }

    if trimmed.starts_with('?') {
        let base_no_query = base_url.split(['?', '#']).next().unwrap_or(base_url);
        return format!("{}{}", base_no_query, trimmed);
    }

    let base_dir = match base_path.rfind('/') {
        Some(idx) => &base_path[..=idx],
        None => "/",
    };

    let (rel_path, suffix) = match trimmed.find(['?', '#']) {
        Some(idx) => (&trimmed[..idx], &trimmed[idx..]),
        None => (trimmed, ""),
    };

    let combined = format!("{}{}", base_dir, rel_path);
    let normalized = normalize_path(&combined);
    format!("{}://{}{}{}", scheme, authority, normalized, suffix)
}

fn normalize_path(path: &str) -> String {
    let mut segments: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    let mut out = String::from("/");
    out.push_str(&segments.join("/"));
    if path.ends_with('/') && !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// Rewrites relative `url(...)` references in a remote CSS stylesheet against `sheet_url`.
pub fn rewrite_css_urls(css: &str, sheet_url: &str) -> String {
    if !is_http_url(sheet_url) || !css.contains("url(") {
        return css.to_string();
    }
    let mut out = String::with_capacity(css.len() + 64);
    let mut rest = css;
    while let Some(pos) = rest.find("url(") {
        out.push_str(&rest[..pos + 4]);
        let after = &rest[pos + 4..];
        let trimmed = after.trim_start();
        let leading_ws = after.len() - trimmed.len();
        out.push_str(&after[..leading_ws]);

        if let Some(quote @ ('\'' | '"')) = trimmed.chars().next() {
            let inner_after = &trimmed[1..];
            if let Some(end_q) = inner_after.find(quote) {
                let raw_url = &inner_after[..end_q];
                let resolved = resolve_url(sheet_url, raw_url);
                out.push(quote);
                out.push_str(&resolved);
                out.push(quote);
                rest = &inner_after[end_q + 1..];
                continue;
            }
        } else if let Some(end_p) = trimmed.find(')') {
            let raw_url = trimmed[..end_p].trim();
            let resolved = resolve_url(sheet_url, raw_url);
            out.push_str(&resolved);
            out.push(')');
            rest = &trimmed[end_p + 1..];
            continue;
        }
        rest = trimmed;
    }
    out.push_str(rest);
    out
}

/// Decodes a standard base64 string (ignoring ASCII whitespace).
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;

    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}
