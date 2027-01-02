//! `node:path` implementation (POSIX semantics matching Node on Linux).

use std::collections::BTreeMap;

use crate::value::JsVal;

pub fn sep() -> &'static str {
	std::path::MAIN_SEPARATOR_STR
}

pub fn delimiter() -> &'static str {
	if cfg!(windows) { ";" } else { ":" }
}

#[inline]
fn is_already_normalized(p: &str) -> bool {
	if p == "/" {
		return true;
	}
	let rest = p.strip_prefix('/').unwrap_or(p);
	let rest = rest.strip_suffix('/').unwrap_or(rest);
	if rest.is_empty() {
		return false;
	}
	for seg in rest.split('/') {
		if seg.is_empty() || seg == "." || seg == ".." {
			return false;
		}
	}
	true
}

pub fn normalize(p: &str) -> String {
	if p.is_empty() {
		return ".".to_owned();
	}
	if is_already_normalized(p) {
		return p.to_owned();
	}
	let is_abs = p.starts_with('/');
	let trailing_slash = p.ends_with('/');
	let mut parts: Vec<&str> = Vec::with_capacity(8);
	for seg in p.split('/') {
		if seg.is_empty() || seg == "." {
			continue;
		}
		if seg == ".." {
			if let Some(&last) = parts.last() {
				if last != ".." {
					parts.pop();
					continue;
				}
			}
			if !is_abs {
				parts.push("..");
			}
		} else {
			parts.push(seg);
		}
	}
	let cap = parts.iter().map(|s| s.len() + 1).sum::<usize>() + 2;
	let mut res = String::with_capacity(cap);
	if is_abs {
		res.push('/');
	}
	for (i, seg) in parts.iter().enumerate() {
		if i > 0 {
			res.push('/');
		}
		res.push_str(seg);
	}
	if parts.is_empty() && !is_abs {
		res.push('.');
	}
	if trailing_slash && !res.ends_with('/') {
		res.push('/');
	}
	res
}

pub fn join(parts: &[String]) -> String {
	if parts.is_empty() {
		return ".".to_owned();
	}
	let cap = parts.iter().map(|s| s.len() + 1).sum::<usize>();
	let mut joined = String::with_capacity(cap);
	for s in parts {
		if s.is_empty() {
			continue;
		}
		if !joined.is_empty() {
			joined.push('/');
		}
		joined.push_str(s);
	}
	if joined.is_empty() {
		".".to_owned()
	} else {
		normalize(&joined)
	}
}

pub fn resolve(parts: &[String]) -> String {
	let mut first = parts.len();
	let mut count = 0usize;
	let mut total_len = 0usize;
	let mut resolved_abs = false;
	for (i, p) in parts.iter().enumerate().rev() {
		if p.is_empty() {
			continue;
		}
		first = i;
		total_len += p.len() + usize::from(count > 0);
		count += 1;
		if p.starts_with('/') {
			resolved_abs = true;
			break;
		}
	}
	let mut norm = if count == 1 && resolved_abs {
		normalize(&parts[first])
	} else {
		let resolved = if !resolved_abs {
			let cwd = std::env::current_dir()
				.map(|d| d.to_string_lossy().into_owned())
				.unwrap_or_else(|_| "/".to_owned());
			if count == 0 {
				cwd
			} else {
				let mut s = String::with_capacity(cwd.len() + 1 + total_len);
				s.push_str(&cwd);
				for p in &parts[first..] {
					if p.is_empty() {
						continue;
					}
					s.push('/');
					s.push_str(p);
				}
				s
			}
		} else {
			let mut s = String::with_capacity(total_len);
			let mut wrote = false;
			for p in &parts[first..] {
				if p.is_empty() {
					continue;
				}
				if wrote {
					s.push('/');
				}
				s.push_str(p);
				wrote = true;
			}
			s
		};
		normalize(&resolved)
	};
	if norm.len() > 1 && norm.ends_with('/') {
		let trimmed = norm.trim_end_matches('/').len();
		norm.truncate(trimmed.max(1));
	}
	norm
}

fn resolve_one(p: &str) -> String {
	let mut norm = if p.starts_with('/') {
		normalize(p)
	} else {
		let cwd = std::env::current_dir()
			.map(|d| d.to_string_lossy().into_owned())
			.unwrap_or_else(|_| "/".to_owned());
		if p.is_empty() {
			normalize(&cwd)
		} else {
			let mut s = String::with_capacity(cwd.len() + 1 + p.len());
			s.push_str(&cwd);
			s.push('/');
			s.push_str(p);
			normalize(&s)
		}
	};
	if norm.len() > 1 && norm.ends_with('/') {
		let trimmed = norm.trim_end_matches('/').len();
		norm.truncate(trimmed.max(1));
	}
	norm
}

pub fn is_absolute(p: &str) -> bool {
	p.starts_with('/')
}

pub fn dirname(p: &str) -> String {
	if p.is_empty() {
		return ".".to_owned();
	}
	let trimmed = if p.len() > 1 { p.trim_end_matches('/') } else { p };
	if trimmed.is_empty() {
		return "/".to_owned();
	}
	match trimmed.rfind('/') {
		None => ".".to_owned(),
		Some(0) => "/".to_owned(),
		Some(i) => trimmed[..i].to_owned(),
	}
}

pub fn basename(p: &str, ext: Option<&str>) -> String {
	let trimmed = p.trim_end_matches('/');
	if trimmed.is_empty() {
		return if p.starts_with('/') { "/".to_owned() } else { String::new() };
	}
	let base = match trimmed.rfind('/') {
		Some(i) => &trimmed[i + 1..],
		None => trimmed,
	};
	if let Some(ext) = ext {
		if !ext.is_empty() && base.ends_with(ext) && base.len() > ext.len() {
			return base[..base.len() - ext.len()].to_owned();
		}
	}
	base.to_owned()
}

pub fn extname(p: &str) -> String {
	let base = basename(p, None);
	if base.is_empty() || base == "." || base == ".." {
		return String::new();
	}
	match base.rfind('.') {
		None | Some(0) => String::new(),
		Some(i) => base[i..].to_owned(),
	}
}

pub fn relative(from: &str, to: &str) -> String {
	let f = resolve_one(from);
	let t = resolve_one(to);
	if f == t {
		return String::new();
	}
	let mut f_it = f.split('/').filter(|s| !s.is_empty());
	let mut t_it = t.split('/').filter(|s| !s.is_empty());
	let (up, t_first_diff) = loop {
		match (f_it.next(), t_it.next()) {
			(Some(a), Some(b)) if a == b => continue,
			(Some(_), b) => break (1 + f_it.count(), b),
			(None, b) => break (0, b),
		}
	};
	let mut out = String::with_capacity(up * 3 + t.len());
	for _ in 0..up {
		if !out.is_empty() {
			out.push('/');
		}
		out.push_str("..");
	}
	if let Some(seg) = t_first_diff {
		if !out.is_empty() {
			out.push('/');
		}
		out.push_str(seg);
		for seg in t_it {
			out.push('/');
			out.push_str(seg);
		}
	}
	out
}

pub fn parse(p: &str) -> JsVal {
	let root = if p.starts_with('/') { "/" } else { "" };
	let dir = if p.is_empty() { String::new() } else { dirname(p) };
	let base = basename(p, None);
	let ext = extname(p);
	let name = if !ext.is_empty() && base.ends_with(&ext) {
		base[..base.len() - ext.len()].to_owned()
	} else {
		base.clone()
	};
	let mut m = BTreeMap::new();
	m.insert("root".to_owned(), JsVal::Str(root.to_owned()));
	m.insert("dir".to_owned(), JsVal::Str(dir));
	m.insert("base".to_owned(), JsVal::Str(base));
	m.insert("ext".to_owned(), JsVal::Str(ext));
	m.insert("name".to_owned(), JsVal::Str(name));
	JsVal::Object(m)
}

pub fn format(obj: &JsVal) -> String {
	let Some(m) = obj.as_object() else {
		return String::new();
	};
	let dir_v = m.get("dir");
	let root_v = m.get("root");
	let base_v = m.get("base");
	let dir = dir_v.map(JsVal::borrow_str).unwrap_or_default();
	let root = root_v.map(JsVal::borrow_str).unwrap_or_default();
	let base = base_v.map(JsVal::borrow_str).unwrap_or_default();
	let name = m.get("name").map(JsVal::borrow_str).unwrap_or_default();
	let ext = m.get("ext").map(JsVal::borrow_str).unwrap_or_default();
	let use_base = !matches!(base_v, None | Some(JsVal::Undefined)) && !base.is_empty();
	let base_len = if use_base { base.len() } else { name.len() + ext.len() };
	let has_dir = !matches!(dir_v, None | Some(JsVal::Undefined)) && !dir.is_empty();
	let has_root = !matches!(root_v, None | Some(JsVal::Undefined)) && !root.is_empty();
	let mut out = String::with_capacity(
		base_len + if has_dir { dir.len() + 1 } else if has_root { root.len() } else { 0 },
	);
	if has_dir {
		out.push_str(&dir);
		if dir != root {
			out.push('/');
		}
	} else if has_root {
		out.push_str(&root);
	}
	if use_base {
		out.push_str(&base);
	} else {
		out.push_str(&name);
		out.push_str(&ext);
	}
	out
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"join" => {
			let parts: Vec<String> = args.iter().map(JsVal::as_str_lossy).collect();
			Ok(JsVal::Str(join(&parts)))
		}
		"resolve" => {
			let parts: Vec<String> = args.iter().map(JsVal::as_str_lossy).collect();
			Ok(JsVal::Str(resolve(&parts)))
		}
		"normalize" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			Ok(JsVal::Str(normalize(&p)))
		}
		"basename" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let ext = args.get(1).map(JsVal::borrow_str);
			Ok(JsVal::Str(basename(&p, ext.as_deref())))
		}
		"dirname" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			Ok(JsVal::Str(dirname(&p)))
		}
		"extname" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			Ok(JsVal::Str(extname(&p)))
		}
		"isAbsolute" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			Ok(JsVal::Bool(is_absolute(&p)))
		}
		"relative" => {
			let from = args.first().map(JsVal::borrow_str).unwrap_or_default();
			let to = args.get(1).map(JsVal::borrow_str).unwrap_or_default();
			Ok(JsVal::Str(relative(&from, &to)))
		}
		"parse" => {
			let p = args.first().map(JsVal::borrow_str).unwrap_or_default();
			Ok(parse(&p))
		}
		"format" => match args.first() {
			Some(obj) => Ok(JsVal::Str(format(obj))),
			None => Ok(JsVal::Str(format(&JsVal::Undefined))),
		},
		"sep" => Ok(JsVal::Str(sep().to_owned())),
		"delimiter" => Ok(JsVal::Str(delimiter().to_owned())),
		other => Err(super::method_not_a_function("path", other)),
	}
}
