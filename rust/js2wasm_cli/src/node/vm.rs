//! `node:vm` implementation backed by isolated `js2wasm` `Session` realms:
//! `createContext` (with `microtaskMode`), `isContext`, `runInContext`,
//! `runInNewContext`, `runInThisContext`, `Script`, `compileFunction`,
//! `SourceTextModule`, `SyntheticModule`, `constants`.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};

use crate::session::Session;
use crate::value::JsVal;

struct ContextEntry {
	globals: BTreeMap<String, JsVal>,
	#[allow(dead_code)]
	microtask_mode: String,
}

struct ScriptEntry {
	code: String,
	filename: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ModuleStatus {
	Unlinked,
	Linked,
	Evaluated,
	Errored,
}

impl ModuleStatus {
	pub fn as_str(self) -> &'static str {
		match self {
			Self::Unlinked => "unlinked",
			Self::Linked => "linked",
			Self::Evaluated => "evaluated",
			Self::Errored => "errored",
		}
	}
}

struct VmModuleEntry {
	source: Option<String>,
	identifier: String,
	status: ModuleStatus,
	exports: BTreeMap<String, JsVal>,
}

#[derive(Default)]
struct VmStore {
	next_id: u64,
	contexts: HashMap<u64, ContextEntry>,
	scripts: HashMap<u64, ScriptEntry>,
	modules: HashMap<u64, VmModuleEntry>,
}

static STORE: OnceLock<Mutex<VmStore>> = OnceLock::new();

fn store() -> &'static Mutex<VmStore> {
	STORE.get_or_init(|| Mutex::new(VmStore::default()))
}

pub fn create_context(sandbox: Option<&BTreeMap<String, JsVal>>) -> u64 {
	create_context_with_options(sandbox, "afterEvaluate")
}

pub fn create_context_with_options(
	sandbox: Option<&BTreeMap<String, JsVal>>,
	microtask_mode: &str,
) -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	let mut globals = BTreeMap::new();
	if let Some(sb) = sandbox {
		for (k, v) in sb {
			globals.insert(k.clone(), v.clone());
		}
	}
	s.contexts.insert(
		id,
		ContextEntry {
			globals,
			microtask_mode: microtask_mode.to_owned(),
		},
	);
	id
}

pub fn is_context(id: u64) -> bool {
	store().lock().unwrap().contexts.contains_key(&id)
}

pub fn create_script(code: &str, filename: &str) -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.scripts.insert(
		id,
		ScriptEntry {
			code: code.to_owned(),
			filename: filename.to_owned(),
		},
	);
	id
}

fn push_u64_dec(out: &mut String, mut v: u64) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = 20usize;
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
}

fn invalid_script_handle(script_id: u64) -> String {
	let mut msg = String::with_capacity(56);
	msg.push_str("TypeError: invalid vm.Script handle ");
	push_u64_dec(&mut msg, script_id);
	msg
}

pub fn script_run_in_context(script_id: u64, ctx_id: u64) -> Result<JsVal, String> {
	let (code, filename) = {
		let s = store().lock().unwrap();
		let sc = s
			.scripts
			.get(&script_id)
			.ok_or_else(|| invalid_script_handle(script_id))?;
		(sc.code.clone(), sc.filename.clone())
	};
	run_in_context(&code, ctx_id, &filename)
}

pub fn script_run_in_new_context(
	script_id: u64,
	sandbox: Option<&BTreeMap<String, JsVal>>,
) -> Result<JsVal, String> {
	let (code, filename) = {
		let s = store().lock().unwrap();
		let sc = s
			.scripts
			.get(&script_id)
			.ok_or_else(|| invalid_script_handle(script_id))?;
		(sc.code.clone(), sc.filename.clone())
	};
	run_in_new_context(&code, sandbox, &filename)
}

pub fn script_create_cached_data(script_id: u64) -> Result<Vec<u8>, String> {
	let (code, filename) = {
		let s = store().lock().unwrap();
		let sc = s
			.scripts
			.get(&script_id)
			.ok_or_else(|| invalid_script_handle(script_id))?;
		(sc.code.clone(), sc.filename.clone())
	};
	let compiled = js2wasm::compile_js_to_wasm(&code, &filename)?;
	Ok(compiled.wasm_binary)
}

pub fn compile_function(
	code: &str,
	params: &[String],
	sandbox: Option<&BTreeMap<String, JsVal>>,
	filename: &str,
	args: &[JsVal],
) -> Result<JsVal, String> {
	let mut session = Session::create();
	if let Some(sb) = sandbox {
		for (k, v) in sb {
			session.set_global(k, v.clone());
		}
	}
	for (p, a) in params.iter().zip(args.iter()) {
		session.set_global(p, a.clone());
	}
	let cap = 20 + code.len() + params.len() * 8 + args.len() * 12;
	let mut wrapped = String::with_capacity(cap);
	wrapped.push_str("(function(");
	for (i, p) in params.iter().enumerate() {
		if i > 0 {
			wrapped.push_str(", ");
		}
		wrapped.push_str(p);
	}
	wrapped.push_str("){\n");
	wrapped.push_str(code);
	wrapped.push_str("\n})(");
	for (i, v) in args.iter().enumerate() {
		if i > 0 {
			wrapped.push_str(", ");
		}
		if let Ok(s) = serde_json::to_string(&v.to_json()) {
			wrapped.push_str(&s);
		} else {
			wrapped.push_str("undefined");
		}
	}
	wrapped.push(')');
	let res = session.eval(&wrapped, filename);
	if let Some(err) = res.error {
		Err(err)
	} else {
		Ok(res.value)
	}
}

pub fn create_source_text_module(source: &str, identifier: &str) -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	s.modules.insert(
		id,
		VmModuleEntry {
			source: Some(source.to_owned()),
			identifier: identifier.to_owned(),
			status: ModuleStatus::Unlinked,
			exports: BTreeMap::new(),
		},
	);
	id
}

pub fn create_synthetic_module(export_names: &[String], identifier: &str) -> u64 {
	let mut s = store().lock().unwrap();
	s.next_id += 1;
	let id = s.next_id;
	let mut exports = BTreeMap::new();
	for name in export_names {
		exports.insert(name.clone(), JsVal::Undefined);
	}
	s.modules.insert(
		id,
		VmModuleEntry {
			source: None,
			identifier: identifier.to_owned(),
			status: ModuleStatus::Unlinked,
			exports,
		},
	);
	id
}

fn invalid_vm_module_handle(mod_id: u64) -> String {
	let mut msg = String::with_capacity(52);
	msg.push_str("Error: invalid vm.Module handle ");
	push_u64_dec(&mut msg, mod_id);
	msg
}

pub fn module_link(mod_id: u64) -> Result<(), String> {
	let mut s = store().lock().unwrap();
	let m = s
		.modules
		.get_mut(&mod_id)
		.ok_or_else(|| invalid_vm_module_handle(mod_id))?;
	m.status = ModuleStatus::Linked;
	Ok(())
}

pub fn module_evaluate(mod_id: u64) -> Result<JsVal, String> {
	let (src_opt, identifier) = {
		let s = store().lock().unwrap();
		let m = s
			.modules
			.get(&mod_id)
			.ok_or_else(|| invalid_vm_module_handle(mod_id))?;
		(m.source.clone(), m.identifier.clone())
	};
	if let Some(src) = src_opt {
		let mut session = Session::create();
		let res = session.eval(&src, &identifier);
		let mut s = store().lock().unwrap();
		if let Some(m) = s.modules.get_mut(&mod_id) {
			if res.error.is_some() {
				m.status = ModuleStatus::Errored;
			} else {
				m.status = ModuleStatus::Evaluated;
				for (k, v) in session.snapshot_user_globals() {
					m.exports.insert(k, v);
				}
			}
		}
		if let Some(err) = res.error {
			return Err(err);
		}
		Ok(res.value)
	} else {
		let mut s = store().lock().unwrap();
		if let Some(m) = s.modules.get_mut(&mod_id) {
			m.status = ModuleStatus::Evaluated;
		}
		Ok(JsVal::Undefined)
	}
}

pub fn module_set_export(mod_id: u64, name: &str, val: JsVal) -> Result<(), String> {
	let mut s = store().lock().unwrap();
	let m = s
		.modules
		.get_mut(&mod_id)
		.ok_or_else(|| invalid_vm_module_handle(mod_id))?;
	m.exports.insert(name.to_owned(), val);
	Ok(())
}

pub fn module_get_export(mod_id: u64, name: &str) -> Result<JsVal, String> {
	let s = store().lock().unwrap();
	let m = s
		.modules
		.get(&mod_id)
		.ok_or_else(|| invalid_vm_module_handle(mod_id))?;
	Ok(m.exports.get(name).cloned().unwrap_or(JsVal::Undefined))
}

pub fn module_get_status(mod_id: u64) -> Result<&'static str, String> {
	let s = store().lock().unwrap();
	let m = s
		.modules
		.get(&mod_id)
		.ok_or_else(|| invalid_vm_module_handle(mod_id))?;
	Ok(m.status.as_str())
}

pub fn run_in_context(code: &str, ctx_id: u64, filename: &str) -> Result<JsVal, String> {
	let initial = {
		let s = store().lock().unwrap();
		s.contexts
			.get(&ctx_id)
			.map(|c| c.globals.clone())
			.ok_or_else(|| {
				let mut msg = String::with_capacity(89);
				msg.push_str("TypeError: The \"contextifiedObject\" argument must be an vm.Context (");
				push_u64_dec(&mut msg, ctx_id);
				msg.push(')');
				msg
			})?
	};
	let mut session = Session::create();
	for (k, v) in initial {
		session.set_global(&k, v);
	}
	let res = session.eval(code, filename);
	{
		let mut s = store().lock().unwrap();
		if let Some(ctx) = s.contexts.get_mut(&ctx_id) {
			for (k, v) in session.snapshot_user_globals() {
				ctx.globals.insert(k, v);
			}
		}
	}
	if let Some(err) = res.error {
		Err(err)
	} else {
		Ok(res.value)
	}
}

pub fn run_in_new_context(
	code: &str,
	sandbox: Option<&BTreeMap<String, JsVal>>,
	filename: &str,
) -> Result<JsVal, String> {
	let mut session = Session::create();
	if let Some(sb) = sandbox {
		for (k, v) in sb {
			session.set_global(k, v.clone());
		}
	}
	let res = session.eval(code, filename);
	if let Some(err) = res.error {
		Err(err)
	} else {
		Ok(res.value)
	}
}

pub fn get_context_snapshot(ctx_id: u64) -> Option<BTreeMap<String, JsVal>> {
	store().lock().unwrap().contexts.get(&ctx_id).map(|c| c.globals.clone())
}

fn extract_id(val: Option<&JsVal>, field: &str) -> u64 {
	val.map(|v| match v {
		JsVal::Number(n) => *n as u64,
		JsVal::Object(m) => m.get(field).map(JsVal::as_i64).unwrap_or(0) as u64,
		_ => 0,
	})
	.unwrap_or(0)
}

pub fn call(method: &str, args: &[JsVal]) -> Result<JsVal, String> {
	match method {
		"createContext" => {
			let sb = args.first().and_then(JsVal::as_object);
			let mode = args
				.get(1)
				.and_then(JsVal::as_object)
				.and_then(|m| m.get("microtaskMode"))
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| "afterEvaluate".to_owned());
			let id = create_context_with_options(sb, &mode);
			let mut m = sb.cloned().unwrap_or_default();
			m.insert("__vm_ctx_id".to_owned(), JsVal::Number(id as f64));
			m.insert("microtaskMode".to_owned(), JsVal::Str(mode));
			Ok(JsVal::Object(m))
		}
		"isContext" => Ok(JsVal::Bool(is_context(extract_id(args.first(), "__vm_ctx_id")))),
		"runInContext" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let id = extract_id(args.get(1), "__vm_ctx_id");
			let filename = args
				.get(2)
				.and_then(|o| match o {
					JsVal::Str(s) => Some(s.clone()),
					JsVal::Object(m) => m.get("filename").map(JsVal::as_str_lossy),
					_ => None,
				})
				.unwrap_or_else(|| "evalmachine.<anonymous>".to_owned());
			run_in_context(&code, id, &filename)
		}
		"runInNewContext" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let sb = args.get(1).and_then(JsVal::as_object);
			let filename = args
				.get(2)
				.and_then(|o| match o {
					JsVal::Str(s) => Some(s.clone()),
					JsVal::Object(m) => m.get("filename").map(JsVal::as_str_lossy),
					_ => None,
				})
				.unwrap_or_else(|| "evalmachine.<anonymous>".to_owned());
			run_in_new_context(&code, sb, &filename)
		}
		"runInThisContext" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			run_in_new_context(&code, None, "evalmachine.<anonymous>")
		}
		"createScript" | "Script" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let filename = args
				.get(1)
				.and_then(|o| match o {
					JsVal::Str(s) => Some(s.clone()),
					JsVal::Object(m) => m.get("filename").map(JsVal::as_str_lossy),
					_ => None,
				})
				.unwrap_or_else(|| "evalmachine.<anonymous>".to_owned());
			let id = create_script(&code, &filename);
			Ok(JsVal::obj_from_pairs([
				("__vm_script_id", JsVal::Number(id as f64)),
				("filename", JsVal::Str(filename)),
			]))
		}
		"scriptRunInContext" => {
			let sid = extract_id(args.first(), "__vm_script_id");
			let cid = extract_id(args.get(1), "__vm_ctx_id");
			script_run_in_context(sid, cid)
		}
		"scriptRunInNewContext" => {
			let sid = extract_id(args.first(), "__vm_script_id");
			let sb = args.get(1).and_then(JsVal::as_object);
			script_run_in_new_context(sid, sb)
		}
		"scriptRunInThisContext" => {
			let sid = extract_id(args.first(), "__vm_script_id");
			script_run_in_new_context(sid, None)
		}
		"scriptCreateCachedData" => {
			let sid = extract_id(args.first(), "__vm_script_id");
			Ok(JsVal::Bytes(script_create_cached_data(sid)?))
		}
		"compileFunction" => {
			let code = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let params: Vec<String> = args
				.get(1)
				.and_then(JsVal::as_array)
				.map(|a| a.iter().map(JsVal::as_str_lossy).collect())
				.unwrap_or_default();
			let call_args = args.get(2).and_then(JsVal::as_array).unwrap_or(&[]);
			compile_function(&code, &params, None, "evalmachine.<anonymous>", call_args)
		}
		"createSourceTextModule" => {
			let src = args.first().map(JsVal::as_str_lossy).unwrap_or_default();
			let ident = args
				.get(1)
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| "vm:module".to_owned());
			let id = create_source_text_module(&src, &ident);
			Ok(JsVal::obj_from_pairs([("__vm_mod_id", JsVal::Number(id as f64))]))
		}
		"createSyntheticModule" => {
			let names: Vec<String> = args
				.first()
				.and_then(JsVal::as_array)
				.map(|a| a.iter().map(JsVal::as_str_lossy).collect())
				.unwrap_or_default();
			let ident = args
				.get(1)
				.map(JsVal::as_str_lossy)
				.unwrap_or_else(|| "vm:synthetic".to_owned());
			let id = create_synthetic_module(&names, &ident);
			Ok(JsVal::obj_from_pairs([("__vm_mod_id", JsVal::Number(id as f64))]))
		}
		"moduleLink" => {
			module_link(extract_id(args.first(), "__vm_mod_id"))?;
			Ok(JsVal::Undefined)
		}
		"moduleEvaluate" => module_evaluate(extract_id(args.first(), "__vm_mod_id")),
		"moduleSetExport" => {
			let id = extract_id(args.first(), "__vm_mod_id");
			let name = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			let val = args.get(2).cloned().unwrap_or(JsVal::Undefined);
			module_set_export(id, &name, val)?;
			Ok(JsVal::Undefined)
		}
		"moduleGetExport" => {
			let id = extract_id(args.first(), "__vm_mod_id");
			let name = args.get(1).map(JsVal::as_str_lossy).unwrap_or_default();
			module_get_export(id, &name)
		}
		"moduleGetStatus" => {
			let id = extract_id(args.first(), "__vm_mod_id");
			Ok(JsVal::Str(module_get_status(id)?.to_owned()))
		}
		"constants" => Ok(JsVal::obj_from_pairs([
			("USE_MAIN_CONTEXT_DEFAULT_LOADER", JsVal::Number(1.0)),
			("DONT_CONTEXTIFY", JsVal::Number(2.0)),
		])),
		other => Err(super::method_not_a_function("vm", other)),
	}
}
