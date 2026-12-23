//! `node:path` implementation (POSIX semantics matching Node on Linux).

use std::collections::BTreeMap;

use crate::value::JsVal;

pub fn sep() -> &'static str {
	std::path::MAIN_SEPARATOR_STR
}

pub fn delimiter() -> &'static str {
	if cfg!(windows) { ";" } else { ":" }
}

pub fn normalize(p: &str) -> String {
	if p.is_empty() {
		return ".".to_owned();
	}
	let is_abs = p.starts_with('/');
	let trailing_slash = p.ends_with('/');
	let mut parts: Vec<&str> = Vec::new();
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
	let mut res = parts.join("/");
	if res.is_empty() && !is_abs {
		res.push('.');
	}
	if trailing_slash && !res.ends_with('/') {
		res.push('/');
	}
	if is_abs {
		format!("/{res}")
	} else {
		res
	}
}

pub fn join(parts: &[String]) -> String {
	if parts.is_empty() {
		return ".".to_owned();
	}
	let joined = parts
		.iter()
		.filter(|s| !s.is_empty())
		.cloned()
		.collect::<Vec<_>>()
		.join("/");
	if joined.is_empty() {
		".".to_owned()
	} else {
		normalize(&joined)
	}
}

pub fn resolve(parts: &[String]) -> String {
	let mut resolved = String::new();
	let mut resolved_abs = false;
	for p in parts.iter().rev() {
		if p.is_empty() {
			continue;
		}
		if resolved.is_empty() {
			resolved = p.clone();
		} else {
			resolved = format!("{p}/{resolved}");
		}
		if p.starts_with('/') {
			resolved_abs = true;
			break;
		}
	}
	if !resolved_abs {
		let cwd = std::env::current_dir()
			.map(|d| d.to_string_lossy().into_owned())
			.unwrap_or_else(|_| "/".to_owned());
		resolved = if resolved.is_empty() {
			cwd
		} else {
			format!("{cwd}/{resolved}")
		};
	}
	let norm = normalize(&resolved);
	if norm.len() > 1 && norm.ends_with('/') {
		norm.trim_end_matches('/').to_owned()
	} else {
		norm
	}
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
	let f = resolve(&[from.to_owned()]);
	let t = resolve(&[to.to_owned()]);
	if f == t {
		return String::new();
	}
	let fp: Vec<&str> = f.split('/').filter(|s| !s.is_empty()).collect();
	let tp: Vec<&str> = t.split('/').filter(|s| !s.is_empty()).collect();
	let mut common = 0;
	while common < fp.len() && common < tp.len() && fp[common] == tp[common] {
		common += 1;
	}
	let mut out = Vec::new();
	for _ in common..fp.len() {
		out.push("..");
	}
	for seg in &tp[common..] {
		out.push(*seg);
	}
	out.join("/")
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
	let dir = obj.get("dir").as_str_lossy();
	let root = obj.get("root").as_str_lossy();
	let base = obj.get("base").as_str_lossy();
	let name = obj.get("name").as_str_lossy();
	let ext = obj.get("ext").as_str_lossy();
	let effective_base = if !matches!(obj.get("base"), JsVal::Undefined) && !base.is_empty() {
		base
	} else {
		format!("{name}{ext}")
	};
	if !matches!(obj.get("dir"), JsVal::Undefined) && !dir.is_empty() {
		if dir == root {
			format!("{dir}{effective_base}")
		} else {
			format!("{dir}/{effective_base}")
		}
	} else if !matches!(obj.get("root"), JsVal::Undefined) && !root.is_empty() {
		format!("{root}{effective_base}")
	} else {
		effective_base
	}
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
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(normalize(&p)))
		}
		"basename" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let ext = args.get(1).map(JsVal::as_str_lossy);
			Ok(JsVal::Str(basename(&p, ext.as_deref())))
		}
		"dirname" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(dirname(&p)))
		}
		"extname" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(extname(&p)))
		}
		"isAbsolute" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Bool(is_absolute(&p)))
		}
		"relative" => {
			let from = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let to = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Str(relative(&from, &to)))
		}
		"parse" => {
			let p = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(parse(&p))
		}
		"format" => {
			let obj = args.first().cloned().unwrap_or(JsVal::Undefined);
			Ok(JsVal::Str(format(&obj)))
		}
		"sep" => Ok(JsVal::Str(sep().to_owned())),
		"delimiter" => Ok(JsVal::Str(delimiter().to_owned())),
		other => Err(format!("TypeError: path.{other} is not a function")),
	}
}
