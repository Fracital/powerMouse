//! `node:module` implementation: builtin registry, `require.resolve`,
//! `require.resolve.paths`, `NODE_PATH` lookup, `createRequire`,
//! `.js`/`.mjs`/`.cjs`/`.json`, `package.json` `main`/`exports`, and static
//! ESM import/export inspection via OXC.

use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::ast::ast::Statement;
use oxc::parser::Parser;
use oxc::span::SourceType;

use crate::value::JsVal;

pub const BUILTIN_MODULES: &[&str] = &[
	"assert",
	"async_hooks",
	"buffer",
	"child_process",
	"cluster",
	"console",
	"crypto",
	"dgram",
	"diagnostics_channel",
	"dns",
	"events",
	"fs",
	"http",
	"https",
	"inspector",
	"module",
	"net",
	"os",
	"path",
	"perf_hooks",
	"process",
	"querystring",
	"readline",
	"repl",
	"string_decoder",
	"timers",
	"tls",
	"tty",
	"url",
	"util",
	"v8",
	"vm",
	"worker_threads",
	"zlib",
];

pub fn normalize_specifier(spec: &str) -> &str {
	spec.strip_prefix("node:").unwrap_or(spec)
}

pub fn is_builtin(spec: &str) -> bool {
	let name = normalize_specifier(spec);
	matches!(
		name,
		"assert"
			| "async_hooks"
			| "buffer"
			| "child_process"
			| "cluster"
			| "console"
			| "crypto"
			| "dgram"
			| "diagnostics_channel"
			| "dns"
			| "events"
			| "fs"
			| "http"
			| "https"
			| "inspector"
			| "module"
			| "net"
			| "os"
			| "path"
			| "perf_hooks"
			| "process"
			| "querystring"
			| "readline"
			| "repl"
			| "string_decoder"
			| "timers"
			| "tls"
			| "tty"
			| "url"
			| "util"
			| "v8"
			| "vm"
			| "worker_threads"
			| "zlib"
	)
}

/// Return Node's `require.resolve.paths()` search list including `NODE_PATH`.
pub fn resolve_paths(base_dir: &Path) -> Vec<String> {
	let mut out = Vec::new();
	let mut cur = Some(base_dir);
	while let Some(d) = cur {
		let nm = d.join("node_modules");
		out.push(nm.to_string_lossy().into_owned());
		cur = d.parent();
	}
	if let Ok(node_path) = std::env::var("NODE_PATH") {
		let sep = if cfg!(windows) { ';' } else { ':' };
		for part in node_path.split(sep) {
			if !part.is_empty() {
				out.push(part.to_owned());
			}
		}
	}
	out
}

/// Resolve a module specifier relative to `base_dir` following Node rules:
/// builtins, `.js`/`.cjs`/`.mjs`/`.json` extensions, `package.json` `main`/`exports`,
/// parent `node_modules`, and `NODE_PATH`.
pub fn resolve_module(spec: &str, base_dir: &Path) -> Result<String, String> {
	if is_builtin(spec) {
		let norm = normalize_specifier(spec);
		let mut out = String::with_capacity(5 + norm.len());
		out.push_str("node:");
		out.push_str(norm);
		return Ok(out);
	}
	let candidate = if Path::new(spec).is_absolute() {
		PathBuf::from(spec)
	} else {
		base_dir.join(spec)
	};
	if let Some(found) = try_resolve_file(&candidate).or_else(|| try_resolve_dir(&candidate)) {
		return Ok(found.to_string_lossy().into_owned());
	}
	if !spec.starts_with('.') && !spec.starts_with('/') {
		for search_dir in resolve_paths(base_dir) {
			let nm = Path::new(&search_dir).join(spec);
			if let Some(found) = try_resolve_file(&nm).or_else(|| try_resolve_dir(&nm)) {
				return Ok(found.to_string_lossy().into_owned());
			}
		}
	}
	use std::fmt::Write as _;
	let base_s = base_dir.to_string_lossy();
	let mut msg = String::with_capacity(36 + spec.len() + base_s.len());
	msg.push_str("Error: Cannot find module '");
	msg.push_str(spec);
	msg.push_str("' from '");
	let _ = write!(msg, "{}", base_dir.display());
	msg.push('\'');
	Err(msg)
}

/// Parse static ESM `import` specifiers from a JS/MJS source string using OXC.
pub fn parse_esm_imports(source: &str) -> Vec<String> {
	let allocator = Allocator::default();
	let ret = Parser::new(&allocator, source, SourceType::mjs()).parse();
	let mut imports = Vec::new();
	for stmt in &ret.program.body {
		if let Statement::ImportDeclaration(id) = stmt {
			if let Some(s) = id.source.value.as_str() {
				imports.push(s.to_owned());
			}
		}
	}
	imports
}

fn try_resolve_file(path: &Path) -> Option<PathBuf> {
	if path.is_file() {
		return Some(path.canonicalize().unwrap_or_else(|_| path.to_path_buf()));
	}
	for ext in ["js", "cjs", "mjs", "json"] {
		let mut p = path.as_os_str().to_os_string();
		p.push(".");
		p.push(ext);
		let pb = PathBuf::from(p);
		if pb.is_file() {
			return Some(pb.canonicalize().unwrap_or(pb));
		}
	}
	None
}

fn try_resolve_dir(dir: &Path) -> Option<PathBuf> {
	if !dir.is_dir() {
		return None;
	}
	let pkg_path = dir.join("package.json");
	if pkg_path.is_file() {
		if let Ok(raw) = std::fs::read_to_string(&pkg_path) {
			if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&raw) {
				if let Some(exports) = pkg.get("exports") {
					if let Some(s) = exports.as_str() {
						if let Some(found) = try_resolve_file(&dir.join(s)) {
							return Some(found);
						}
					} else if let Some(dot) = exports.get(".") {
						if let Some(s) = dot.as_str() {
							if let Some(found) = try_resolve_file(&dir.join(s)) {
								return Some(found);
							}
						}
					}
				}
				if let Some(main) = pkg.get("main").and_then(|v| v.as_str()) {
					if let Some(found) = try_resolve_file(&dir.join(main)) {
						return Some(found);
					}
				}
			}
		}
	}
	for idx in ["index.js", "index.cjs", "index.mjs", "index.json"] {
		let p = dir.join(idx);
		if p.is_file() {
			return Some(p.canonicalize().unwrap_or(p));
		}
	}
	None
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"builtinModules" => Ok(JsVal::Array(
			BUILTIN_MODULES.iter().map(|s| JsVal::Str((*s).to_owned())).collect(),
		)),
		"isBuiltin" => {
			let spec = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Bool(is_builtin(&spec)))
		}
		"resolve" => {
			let spec = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let base = args
				.get(1)
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| ".".to_owned());
			Ok(JsVal::Str(resolve_module(&spec, Path::new(&base))?))
		}
		"paths" | "resolvePaths" => {
			let base = args
				.first()
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| ".".to_owned());
			Ok(JsVal::Array(
				resolve_paths(Path::new(&base))
					.into_iter()
					.map(JsVal::Str)
					.collect(),
			))
		}
		"createRequire" => {
			let filename = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let base = Path::new(&filename)
				.parent()
				.unwrap_or_else(|| Path::new("."))
				.to_string_lossy()
				.into_owned();
			Ok(JsVal::obj_from_pairs([
				("__require_base", JsVal::Str(base.clone())),
				("paths", JsVal::Array(resolve_paths(Path::new(&base)).into_iter().map(JsVal::Str).collect())),
			]))
		}
		"parseEsmImports" => {
			let src = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			Ok(JsVal::Array(
				parse_esm_imports(&src).into_iter().map(JsVal::Str).collect(),
			))
		}
		other => Err(super::method_not_a_function("module", other)),
	}
}
