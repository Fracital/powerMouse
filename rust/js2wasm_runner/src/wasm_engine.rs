//! Per-session Wasmtime (Cranelift) WebAssembly runtime and guest JS `WebAssembly`
//! bridge for `js2wasm_runner`.
//!
//! Security model (enforced per `Js2wasmSession`, never shared globally):
//! - W^X: Wasmtime's Cranelift JIT allocates code pages RW, writes machine code,
//!   flushes icache, and flips to RX before execution (never writable+executable).
//! - Deterministic CPU budget: `Config::consume_fuel(true)` + `Store::set_fuel`.
//! - External termination / wall-clock abort: `Config::epoch_interruption(true)` +
//!   `Store::set_epoch_deadline`, wired directly to `Js2wasmSession::terminate()`
//!   and `TerminateHandle::terminate()` via this session's own `wasmtime::Engine`.
//! - Memory / table / instance caps: `StoreLimitsBuilder` attached to each
//!   session's `Store` via `Store::limiter`, preventing a guest from allocating
//!   the 4 GiB Wasm maximum on a shared multi-tenant edge host.
//! - Multi-tenant safety: `Config::wasm_threads(false)` keeps shared memory off
//!   by default while enabling `wasm_simd`, `wasm_bulk_memory`,
//!   `wasm_reference_types`, and `wasm_multi_value`.

use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};

use wasmtime::{
	AsContext, AsContextMut, Config, Engine, Extern, ExternRef, ExternType, Func, Global, GlobalType,
	Instance, Memory, MemoryType, Module, Mutability, OptLevel, Ref, RefType, RootScope, Rooted,
	Store, StoreLimits, StoreLimitsBuilder, Table, TableType, Trap, Val, ValType,
};

use crate::Js2wasmSession;
use crate::runtime::{
	HEAP_TAG_ARRAYBUF, JsError, TAG_HI_ARRAYBUF, TAG_HI_STR,
	host_bump_block,
	TRAP_TERMINATED, VAL_FALSE, VAL_NULL, VAL_TRUE, VAL_UNDEF, VmContext, WASM_PAGE_SIZE,
	alloc_js_str, decode_binary_arg, decode_json_to_val, encode_val_json, format_js_val,
	parse_json_array_elements,
};

/// Default per-session deterministic fuel budget (~4B Wasm instructions per top-level call).
pub const DEFAULT_WASM_FUEL_BUDGET: u64 = 4_000_000_000;
/// Default per-session linear memory ceiling (512 MiB = 8192 Wasm pages).
pub const DEFAULT_WASM_MAX_MEMORY_BYTES: usize = 512 * 1024 * 1024;
/// Default per-session table element cap.
pub const DEFAULT_WASM_MAX_TABLE_ELEMENTS: usize = 10_000;
/// Default per-session live instance cap.
pub const DEFAULT_WASM_MAX_INSTANCES: usize = 32;
/// Default per-session live table cap.
pub const DEFAULT_WASM_MAX_TABLES: usize = 16;
/// Default per-session live memory cap.
pub const DEFAULT_WASM_MAX_MEMORIES: usize = 8;
/// Default per-session epoch deadline (1 tick; `session.terminate()` bumps epoch by 1).
pub const DEFAULT_WASM_EPOCH_DEADLINE: u64 = 1;

/// Per-session compiled `wasmtime::Module` LRU cache bounds.
const SESSION_MODULE_CACHE_MAX_ENTRIES: usize = 16;
const SESSION_MODULE_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Process-wide serialized `.cwasm` artifact LRU cache bounds.
const GLOBAL_CWASM_CACHE_MAX_ENTRIES: usize = 16;
const GLOBAL_CWASM_CACHE_MAX_BYTES: usize = 128 * 1024 * 1024;

/// Per-process collision-resistant cache key for guest WebAssembly modules.
/// Keyed by exact byte length plus two independent OS-seeded SipHash-1-3 hashes
/// so untrusted guests cannot craft cross-session cache collisions.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
struct WasmCacheKey {
	len: usize,
	h1: u64,
	h2: u64,
}

impl WasmCacheKey {
	fn from_bytes(bytes: &[u8]) -> Self {
		static STATE_1: OnceLock<RandomState> = OnceLock::new();
		static STATE_2: OnceLock<RandomState> = OnceLock::new();
		let mut hasher1 = STATE_1.get_or_init(RandomState::new).build_hasher();
		hasher1.write(bytes);
		let mut hasher2 = STATE_2.get_or_init(RandomState::new).build_hasher();
		hasher2.write(bytes);
		Self {
			len: bytes.len(),
			h1: hasher1.finish(),
			h2: hasher2.finish(),
		}
	}
}

struct BoundedLru<V> {
	entries: HashMap<WasmCacheKey, (V, usize)>,
	order: VecDeque<WasmCacheKey>,
	total_bytes: usize,
	max_entries: usize,
	max_bytes: usize,
}

impl<V: Clone> BoundedLru<V> {
	fn new(max_entries: usize, max_bytes: usize) -> Self {
		Self {
			entries: HashMap::new(),
			order: VecDeque::new(),
			total_bytes: 0,
			max_entries,
			max_bytes,
		}
	}

	fn touch(&mut self, key: &WasmCacheKey) {
		if let Some(pos) = self.order.iter().position(|k| k == key) {
			self.order.remove(pos);
		}
		self.order.push_back(*key);
	}

	fn get(&mut self, key: &WasmCacheKey) -> Option<V> {
		let val = self.entries.get(key).map(|(v, _)| v.clone())?;
		self.touch(key);
		Some(val)
	}

	fn remove(&mut self, key: &WasmCacheKey) {
		if let Some((_, size)) = self.entries.remove(key) {
			self.total_bytes = self.total_bytes.saturating_sub(size);
			if let Some(pos) = self.order.iter().position(|k| k == key) {
				self.order.remove(pos);
			}
		}
	}

	fn insert(&mut self, key: WasmCacheKey, value: V, byte_size: usize) {
		if self.max_entries == 0 || byte_size > self.max_bytes {
			return;
		}
		self.remove(&key);
		while !self.entries.is_empty()
			&& (self.entries.len() >= self.max_entries
				|| self.total_bytes.saturating_add(byte_size) > self.max_bytes)
		{
			let Some(oldest) = self.order.pop_front() else {
				break;
			};
			if let Some((_, sz)) = self.entries.remove(&oldest) {
				self.total_bytes = self.total_bytes.saturating_sub(sz);
			}
		}
		self.total_bytes = self.total_bytes.saturating_add(byte_size);
		self.entries.insert(key, (value, byte_size));
		self.order.push_back(key);
	}
}

fn global_cwasm_cache() -> &'static Mutex<BoundedLru<Arc<[u8]>>> {
	static CACHE: OnceLock<Mutex<BoundedLru<Arc<[u8]>>>> = OnceLock::new();
	CACHE.get_or_init(|| {
		Mutex::new(BoundedLru::new(
			GLOBAL_CWASM_CACHE_MAX_ENTRIES,
			GLOBAL_CWASM_CACHE_MAX_BYTES,
		))
	})
}

/// Per-session resource and execution limits for guest WebAssembly execution.
#[derive(Debug, Clone)]
pub struct WasmLimits {
	pub fuel_budget: u64,
	pub max_memory_bytes: usize,
	pub max_table_elements: usize,
	pub max_instances: usize,
	pub max_tables: usize,
	pub max_memories: usize,
	pub epoch_deadline: u64,
}

impl Default for WasmLimits {
	fn default() -> Self {
		Self {
			fuel_budget: DEFAULT_WASM_FUEL_BUDGET,
			max_memory_bytes: DEFAULT_WASM_MAX_MEMORY_BYTES,
			max_table_elements: DEFAULT_WASM_MAX_TABLE_ELEMENTS,
			max_instances: DEFAULT_WASM_MAX_INSTANCES,
			max_tables: DEFAULT_WASM_MAX_TABLES,
			max_memories: DEFAULT_WASM_MAX_MEMORIES,
			epoch_deadline: DEFAULT_WASM_EPOCH_DEADLINE,
		}
	}
}

struct WasmStoreData {
	limits: StoreLimits,
}

/// Guest-side JS prelude installed into each `Js2wasmSession` before running any
/// script that references `WebAssembly`. Matches the V8 `globalThis.WebAssembly`
/// shape wrapped by `native/stomp-remote-worker/rw_bootstrap.js:1121-1189`.
pub const WEBASSEMBLY_PRELUDE_JS: &str = r#"
if (typeof globalThis.WebAssembly !== "object" || !globalThis.WebAssembly) {
	function CompileError(msg) {
		this.name = "CompileError";
		this.message = msg || "";
	}
	function LinkError(msg) {
		this.name = "LinkError";
		this.message = msg || "";
	}
	function RuntimeError(msg) {
		this.name = "RuntimeError";
		this.message = msg || "";
	}

	const __wasm_imp_list = [null];
	const __wasm_ext_list = [null, undefined, true, false];
	function __wasm_ext_box(v) {
		if (v === null) return 0;
		if (v === undefined) return 1;
		if (v === true) return 2;
		if (v === false) return 3;
		const id = __wasm_ext_list.length;
		__wasm_ext_list.push(v);
		return id;
	}
	function __wasm_ext_unbox(id) {
		if (!id || id < 0 || id >= __wasm_ext_list.length) return null;
		return __wasm_ext_list[id];
	}
	const __wasm_mem_objs = [];
	function syncWasmMemories() {
		for (let i = 0; i < __wasm_mem_objs.length; i = i + 1) {
			const m = __wasm_mem_objs[i];
			const cur = __wasm_memory_byte_len(m.__wasm_mem_id);
			if (cur !== m.__wasm_last_len) {
				m.buffer = __wasm_memory_buffer(m.__wasm_mem_id);
				m.__wasm_last_len = cur;
			}
		}
	}
	let __wasm_has_pending_exc = false;
	let __wasm_pending_exc = undefined;
	globalThis.__wasm_dispatch_import = function(cbId, ptypes, rtype, argsJson) {
		syncWasmMemories();
		const fn = __wasm_imp_list[cbId];
		const raw = argsJson ? JSON.parse(argsJson) : [];
		const n = ptypes ? ptypes.length : 0;
		for (let i = 0; i < n; i = i + 1) {
			if (ptypes.charAt(i) === "e") {
				raw[i] = __wasm_ext_unbox(raw[i]);
			}
		}
		try {
			const res = fn.apply(undefined, raw);
			if (rtype === "e") return __wasm_ext_box(res);
			return res;
		} catch (e) {
			__wasm_pending_exc = e;
			__wasm_has_pending_exc = true;
			throw e;
		}
	};
	globalThis.__rw_lower_compartment_wasm = function(modId, code, allowSloppy) {
		const res = __wasm_lower_compartment(modId * 2 + (allowSloppy ? 1 : 0), code);
		if (res === null) {
			const err = __wasm_take_error();
			const tab = err.indexOf("\t");
			return { bailed: true, reason: tab >= 0 ? err.slice(tab + 1) : err };
		}
		return res;
	};

	function makePromise(ok, val) {
		return {
			then: function(onOk, onErr) {
				if (ok) {
					if (typeof onOk === "function") {
						try {
							return makePromise(true, onOk(val));
						} catch (e) {
							return makePromise(false, e);
						}
					}
					return makePromise(true, val);
				} else {
					if (typeof onErr === "function") {
						try {
							return makePromise(true, onErr(val));
						} catch (e) {
							return makePromise(false, e);
						}
					}
					return makePromise(false, val);
				}
			},
			catch: function(onErr) {
				if (!ok && typeof onErr === "function") {
					try {
						return makePromise(true, onErr(val));
					} catch (e) {
						return makePromise(false, e);
					}
				}
				return makePromise(ok, val);
			}
		};
	}

	function parseExports(raw) {
		const out = [];
		if (!raw || raw.length === 0) return out;
		const lines = raw.split("\n");
		for (let i = 0; i < lines.length; i = i + 1) {
			const line = lines[i];
			if (!line) continue;
			const parts = line.split("\t");
			const ptypes = parts[2] || "";
			out.push({
				name: parts[0],
				kind: parts[1],
				params: ptypes.length,
				paramTypes: ptypes,
				retType: parts[3] || ""
			});
		}
		return out;
	}

	function parseImports(raw) {
		const out = [];
		if (!raw || raw.length === 0) return out;
		const lines = raw.split("\n");
		for (let i = 0; i < lines.length; i = i + 1) {
			const line = lines[i];
			if (!line) continue;
			const parts = line.split("\t");
			out.push({
				module: parts[0],
				name: parts[1],
				kind: parts[2]
			});
		}
		return out;
	}

	function throwLastWasmError() {
		const raw = __wasm_take_error();
		if (__wasm_has_pending_exc) {
			const exc = __wasm_pending_exc;
			__wasm_pending_exc = undefined;
			__wasm_has_pending_exc = false;
			throw exc;
		}
		if (!raw) return;
		const sep = raw.indexOf("\t");
		const kind = sep >= 0 ? raw.slice(0, sep) : "RuntimeError";
		const msg = sep >= 0 ? raw.slice(sep + 1) : raw;
		if (kind === "CompileError") throw new CompileError(msg);
		if (kind === "LinkError") throw new LinkError(msg);
		if (kind === "TypeError") throw new TypeError(msg);
		if (kind === "RangeError") throw new RangeError(msg);
		throw new RuntimeError(msg);
	}

	function WasmMemory(descOrId, isExisting) {
		let memId = 0;
		if (isExisting === true) {
			memId = descOrId;
		} else {
			const initPages = descOrId && typeof descOrId.initial === "number" ? descOrId.initial : 0;
			const hasMax = descOrId && typeof descOrId.maximum === "number";
			const maxPages = hasMax ? descOrId.maximum : -1;
			memId = __wasm_memory_new(initPages, maxPages);
			if (memId < 0) throwLastWasmError();
		}
		this.__wasm_mem_id = memId;
		this.buffer = __wasm_memory_buffer(memId);
		if (this.buffer === undefined) throwLastWasmError();
		this.__wasm_last_len = this.buffer.byteLength;
		__wasm_mem_objs.push(this);
		const selfMem = this;
		this.grow = function(delta) {
			const prev = __wasm_memory_grow(memId, delta);
			if (prev < 0) throwLastWasmError();
			selfMem.buffer = __wasm_memory_buffer(memId);
			selfMem.__wasm_last_len = selfMem.buffer.byteLength;
			return prev;
		};
	}

	function WasmTable(descOrId, isExisting, elemKind) {
		let tblId = 0;
		let isExt = false;
		if (isExisting === true) {
			tblId = descOrId;
			isExt = elemKind === "e";
		} else {
			const elem = descOrId && descOrId.element ? String(descOrId.element) : "funcref";
			isExt = elem === "externref";
			const initLen = descOrId && typeof descOrId.initial === "number" ? descOrId.initial : 0;
			const hasMax = descOrId && typeof descOrId.maximum === "number";
			const maxLen = hasMax ? descOrId.maximum : -1;
			tblId = __wasm_table_new(JSON.stringify([elem, initLen, maxLen]));
			if (tblId < 0) throwLastWasmError();
		}
		this.__wasm_table_id = tblId;
		this.__wasm_table_is_extern = isExt;
		this.length = __wasm_table_size(tblId);
		const selfTbl = this;
		this.grow = function(delta, initVal) {
			const initHandle = isExt ? __wasm_ext_box(initVal) : 0;
			const prev = __wasm_table_grow(tblId, JSON.stringify([delta, initHandle]));
			if (prev < 0) throwLastWasmError();
			selfTbl.length = __wasm_table_size(tblId);
			return prev;
		};
		this.get = function(idx) {
			const h = __wasm_table_get(tblId, idx);
			if (h < 0) throwLastWasmError();
			if (isExt) return __wasm_ext_unbox(h);
			if (!h) return null;
			return makeTableFunc(tblId, idx);
		};
		this.set = function(idx, val) {
			const h = isExt ? __wasm_ext_box(val) : 0;
			__wasm_table_set(tblId, JSON.stringify([idx, h]));
			throwLastWasmError();
		};
	}

	function unpackWasmReturn(raw, retTypes) {
		if (!retTypes || retTypes.length === 0) return undefined;
		if (retTypes.length === 1) {
			return retTypes.charAt(0) === "e" ? __wasm_ext_unbox(raw) : raw;
		}
		const arr = typeof raw === "string" ? JSON.parse(raw) : [];
		const out = [];
		for (let i = 0; i < retTypes.length; i = i + 1) {
			const v = i < arr.length ? arr[i] : undefined;
			out.push(retTypes.charAt(i) === "e" ? __wasm_ext_unbox(v) : v);
		}
		return out;
	}

	function makeTableFunc(tblId, idx) {
		const initSig = __wasm_table_func_sig(tblId, idx);
		const initSep = initSig !== undefined ? initSig.indexOf("\t") : -1;
		const initArity = initSig !== undefined ? (initSep >= 0 ? initSep : initSig.length) : 0;
		const fn = function(...raw) {
			const sig = __wasm_table_func_sig(tblId, idx);
			if (sig === undefined) throwLastWasmError();
			const sep = sig.indexOf("\t");
			const ptypes = sep >= 0 ? sig.slice(0, sep) : "";
			const rtypes = sep >= 0 ? sig.slice(sep + 1) : "";
			const args = [tblId, idx];
			for (let i = 0; i < ptypes.length; i = i + 1) {
				const v = i < raw.length ? raw[i] : undefined;
				args.push(ptypes.charAt(i) === "e" ? __wasm_ext_box(v) : v);
			}
			const r = __wasm_table_call(JSON.stringify(args));
			throwLastWasmError();
			syncWasmMemories();
			return unpackWasmReturn(r, rtypes);
		};
		Object.defineProperty(fn, "length", {
			value: initArity,
			writable: false,
			enumerable: false,
			configurable: true
		});
		return fn;
	}

	function WasmGlobal(descOrId, valOrExisting) {
		let glbId = 0;
		if (valOrExisting === "__existing__") {
			glbId = descOrId;
		} else {
			const vtype = descOrId && descOrId.value ? descOrId.value : "i32";
			const mutFlag = descOrId && descOrId.mutable ? 1 : 0;
			const initVal = typeof valOrExisting === "number" ? valOrExisting : 0;
			glbId = __wasm_global_new(JSON.stringify([vtype, mutFlag, initVal]));
			if (glbId < 0) throwLastWasmError();
		}
		this.__wasm_global_id = glbId;
		this.value = __wasm_global_get(glbId);
	}

	function WasmModule(bytes) {
		const modId = __wasm_compile(bytes);
		if (modId < 0) throwLastWasmError();
		this.__wasm_mod_id = modId;
	}
	WasmModule.exports = function(mod) {
		const raw = __wasm_module_exports(mod.__wasm_mod_id);
		if (raw === undefined) throwLastWasmError();
		return parseExports(raw);
	};
	WasmModule.imports = function(mod) {
		const raw = __wasm_module_imports(mod.__wasm_mod_id);
		if (raw === undefined) throwLastWasmError();
		return parseImports(raw);
	};
	WasmModule.customSections = function(mod, name) {
		return [];
	};

	function makeExportFn(instId, name, paramTypes, retType) {
		const ptypes = paramTypes || "";
		const rtypes = retType || "";
		const arity = ptypes.length;
		function invoke(payload) {
			const r = __wasm_call_export(payload);
			throwLastWasmError();
			syncWasmMemories();
			return unpackWasmReturn(r, rtypes);
		}
		const fn = arity === 0
			? function() { return invoke(JSON.stringify([instId, name])); }
			: function(...raw) {
				const args = [instId, name];
				for (let i = 0; i < arity; i = i + 1) {
					const v = i < raw.length ? raw[i] : undefined;
					args.push(ptypes.charAt(i) === "e" ? __wasm_ext_box(v) : v);
				}
				return invoke(JSON.stringify(args));
			};
		Object.defineProperty(fn, "length", {
			value: arity,
			writable: false,
			enumerable: false,
			configurable: true
		});
		Object.defineProperty(fn, "name", {
			value: name,
			writable: false,
			enumerable: false,
			configurable: true
		});
		return fn;
	}

	function WasmInstance(mod, importObject) {
		const modId = mod.__wasm_mod_id;
		const imps = parseImports(__wasm_module_imports(modId));
		const spec = [];
		for (let i = 0; i < imps.length; i = i + 1) {
			const imp = imps[i];
			const ns = importObject ? importObject[imp.module] : undefined;
			const val = ns ? ns[imp.name] : undefined;
			if (imp.kind === "function") {
				if (typeof val !== "function") {
					throw new LinkError("missing function import " + imp.module + "." + imp.name);
				}
				const cbId = __wasm_imp_list.length;
				__wasm_imp_list.push(val);
				spec.push([imp.module, imp.name, "function", cbId]);
			} else if (imp.kind === "memory") {
				if (!val || typeof val.__wasm_mem_id !== "number") {
					throw new LinkError("missing memory import " + imp.module + "." + imp.name);
				}
				spec.push([imp.module, imp.name, "memory", val.__wasm_mem_id]);
			} else if (imp.kind === "table") {
				if (!val || typeof val.__wasm_table_id !== "number") {
					throw new LinkError("missing table import " + imp.module + "." + imp.name);
				}
				spec.push([imp.module, imp.name, "table", val.__wasm_table_id]);
			} else if (imp.kind === "global") {
				if (val && typeof val.__wasm_global_id === "number") {
					spec.push([imp.module, imp.name, "global_id", val.__wasm_global_id]);
				} else if (typeof val === "number") {
					spec.push([imp.module, imp.name, "global_val", val]);
				} else {
					throw new LinkError("missing global import " + imp.module + "." + imp.name);
				}
			}
		}

		const instId = __wasm_instantiate(modId, JSON.stringify(spec));
		if (instId < 0) throwLastWasmError();
		this.__wasm_inst_id = instId;
		const exps = parseExports(__wasm_module_exports(modId));
		const exportObj = {};
		for (let i = 0; i < exps.length; i = i + 1) {
			const ex = exps[i];
			if (ex.kind === "function") {
				exportObj[ex.name] = makeExportFn(instId, ex.name, ex.paramTypes, ex.retType);
			} else if (ex.kind === "memory") {
				const memId = __wasm_instance_export_memory(instId, ex.name);
				exportObj[ex.name] = new WasmMemory(memId, true);
			} else if (ex.kind === "table") {
				const tblId = __wasm_instance_export_table(instId, ex.name);
				exportObj[ex.name] = new WasmTable(tblId, true, ex.paramTypes);
			} else if (ex.kind === "global") {
				const glbId = __wasm_instance_export_global(instId, ex.name);
				exportObj[ex.name] = new WasmGlobal(glbId, "__existing__");
			}
		}
		this.exports = exportObj;
	}

	globalThis.WebAssembly = {
		Module: WasmModule,
		Instance: WasmInstance,
		Memory: WasmMemory,
		Table: WasmTable,
		Global: WasmGlobal,
		CompileError: CompileError,
		LinkError: LinkError,
		RuntimeError: RuntimeError,
		validate: function(bytes) {
			return __wasm_validate(bytes);
		},
		compile: function(bytes) {
			try {
				return makePromise(true, new WasmModule(bytes));
			} catch (e) {
				return makePromise(false, e);
			}
		},
		instantiate: function(src, importObject) {
			try {
				if (src && typeof src.__wasm_mod_id === "number") {
					return makePromise(true, new WasmInstance(src, importObject));
				}
				const mod = new WasmModule(src);
				const inst = new WasmInstance(mod, importObject);
				return makePromise(true, { module: mod, instance: inst });
			} catch (e) {
				return makePromise(false, e);
			}
		},
		compileStreaming: function(resp) {
			return makePromise(false, new CompileError("compileStreaming requires Response"));
		},
		instantiateStreaming: function(resp, importObject) {
			return makePromise(false, new CompileError("instantiateStreaming requires Response"));
		}
	};
}
"#;

/// Per-session Wasmtime runtime owning an isolated `Engine`, `Store`, and
/// live Wasm handles (`Module`, `Instance`, `Memory`, `Table`, `Global`).
pub struct WasmRuntime {
	engine: Engine,
	store: Store<WasmStoreData>,
	limits: WasmLimits,
	modules: Vec<Module>,
	module_cache: BoundedLru<Module>,
	instances: Vec<Instance>,
	memories: Vec<Memory>,
	/// Cached `(data_ptr, byte_len)` for each 1-based `mem_id` (index `mem_id - 1`),
	/// refreshed in O(1) via `mem.data_ptr(&store)` / `mem.data_size(&store)` so JS
	/// `TypedArray`/`DataView` reads and writes operate directly on Wasmtime linear memory.
	ext_mem_views: Vec<(*mut u8, usize)>,
	/// Maps 1-based `mem_id` -> `(js_arraybuf_addr, byte_len)` for detaching old headers on grow.
	memory_buffers: HashMap<usize, (usize, usize)>,
	/// Maps 1-based `inst_id` -> list of 1-based `mem_id`s owned/imported by that instance.
	instance_memories: HashMap<usize, Vec<usize>>,
	tables: Vec<Table>,
	/// Maps 1-based `table_id` -> 1-based owning `inst_id`, or `0` if shared across multiple instances.
	table_owners: HashMap<usize, usize>,
	globals: Vec<Global>,
	call_depth: u32,
	last_error: Option<(String, String)>,
	lowerer_cache: Option<(usize, Store<WasmStoreData>, Instance)>,
}

impl WasmRuntime {
	pub fn new(limits: WasmLimits) -> Result<Self, String> {
		let mut config = Config::new();
		// Security enforcement points:
		// 1. Deterministic instruction fuel metering (stops infinite loops).
		config.consume_fuel(true);
		// 2. Epoch interruption (wired to Js2wasmSession::terminate() / TerminateHandle).
		config.epoch_interruption(true);
		// 3. Cranelift JIT with OptLevel::None + parallel compilation for fast
		//    compilation of large guest Wasm modules (W^X enforced by Wasmtime allocator).
		config.cranelift_opt_level(OptLevel::None);
		config.parallel_compilation(true);
		// 4. Web Wasm proposal baseline; shared memory/threads disabled by omitting the `threads` crate feature.
		config.wasm_simd(true);
		config.wasm_bulk_memory(true);
		config.wasm_multi_value(true);
		config.wasm_function_references(true);
		config.wasm_gc(true);

		let engine = Engine::new(&config).map_err(|e| {
			let es = e.to_string();
			let mut msg = String::with_capacity(29 + es.len());
			msg.push_str("wasmtime Engine::new failed: ");
			msg.push_str(&es);
			msg
		})?;

		let store_limits = StoreLimitsBuilder::new()
			.memory_size(limits.max_memory_bytes)
			.table_elements(limits.max_table_elements)
			.instances(limits.max_instances)
			.tables(limits.max_tables)
			.memories(limits.max_memories)
			.build();

		let mut store = Store::new(&engine, WasmStoreData { limits: store_limits });
		store.limiter(|state| &mut state.limits);
		store
			.set_fuel(limits.fuel_budget)
			.map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(26 + es.len());
				msg.push_str("wasmtime set_fuel failed: ");
				msg.push_str(&es);
				msg
			})?;
		store.set_epoch_deadline(limits.epoch_deadline);

		Ok(Self {
			engine,
			store,
			limits,
			modules: Vec::new(),
			module_cache: BoundedLru::new(
				SESSION_MODULE_CACHE_MAX_ENTRIES,
				SESSION_MODULE_CACHE_MAX_BYTES,
			),
			instances: Vec::new(),
			memories: Vec::new(),
			ext_mem_views: Vec::new(),
			memory_buffers: HashMap::new(),
			instance_memories: HashMap::new(),
			tables: Vec::new(),
			table_owners: HashMap::new(),
			globals: Vec::new(),
			call_depth: 0,
			last_error: None,
			lowerer_cache: None,
		})
	}

	pub fn set_last_error(&mut self, kind: &str, msg: &str) {
		self.last_error = Some((kind.to_owned(), msg.to_owned()));
	}

	pub fn take_last_error(&mut self) -> Option<(String, String)> {
		self.last_error.take()
	}

	/// Cloneable, `Send + Sync` handle to this session's `Engine` so
	/// `TerminateHandle::terminate()` can bump only this session's epoch.
	pub fn engine_handle(&self) -> Engine {
		self.engine.clone()
	}

	/// Bump this session's epoch counter to interrupt any in-flight Wasm execution.
	pub fn increment_epoch(&self) {
		self.engine.increment_epoch();
	}

	/// Reset this session's epoch deadline on the active store and any cached
	/// lowerer store so subsequent Wasm calls execute cleanly after a watchdog abort.
	pub fn reset_epoch_deadline(&mut self) {
		self.store.set_epoch_deadline(self.limits.epoch_deadline);
		if let Some((_, ref mut s, _)) = self.lowerer_cache {
			s.set_epoch_deadline(self.limits.epoch_deadline);
		}
	}

	/// Return this session's configured resource limits.
	pub fn limits(&self) -> &WasmLimits {
		&self.limits
	}

	/// Remaining deterministic fuel in this session's `Store`.
	pub fn remaining_fuel(&self) -> u64 {
		self.store.get_fuel().unwrap_or(0)
	}

	/// Validate raw `.wasm` bytes against this session's Wasmtime engine config.
	pub fn validate(&self, bytes: &[u8]) -> bool {
		Module::validate(&self.engine, bytes).is_ok()
	}

	/// Compile raw `.wasm` bytes via Wasmtime/Cranelift and return a 1-based module id.
	///
	/// Checks a bounded per-session `Module` LRU cache first, then a bounded
	/// process-wide serialized-artifact (`.cwasm`) LRU cache that deserializes
	/// into this session's own `Engine` (preserving per-session epoch/fuel/store
	/// isolation), and falls back to `Module::new`.
	pub fn compile(&mut self, bytes: &[u8]) -> Result<usize, String> {
		let key = WasmCacheKey::from_bytes(bytes);
		if let Some(cached) = self.module_cache.get(&key) {
			self.modules.push(cached);
			return Ok(self.modules.len());
		}

		let cached_cwasm = global_cwasm_cache()
			.lock()
			.ok()
			.and_then(|mut cache| cache.get(&key));
		if let Some(cwasm) = cached_cwasm {
			// SAFETY: `cwasm` bytes originate exclusively from `Module::serialize()`
			// in this process and are immutable inside `Arc<[u8]>`.
			match unsafe { Module::deserialize(&self.engine, &cwasm) } {
				Ok(module) => {
					self.module_cache.insert(key, module.clone(), bytes.len());
					self.modules.push(module);
					return Ok(self.modules.len());
				}
				Err(_) => {
					if let Ok(mut cache) = global_cwasm_cache().lock() {
						cache.remove(&key);
					}
				}
			}
		}

		let module = Module::new(&self.engine, bytes).map_err(|e| format!("{e:#}"))?;
		if let Ok(cwasm) = module.serialize() {
			let cwasm_len = cwasm.len();
			if cwasm_len <= GLOBAL_CWASM_CACHE_MAX_BYTES
				&& let Ok(mut cache) = global_cwasm_cache().lock()
			{
				cache.insert(key, Arc::from(cwasm), cwasm_len);
			}
		}
		self.module_cache.insert(key, module.clone(), bytes.len());
		self.modules.push(module);
		Ok(self.modules.len())
	}

	/// Run `lowerer.wasm` directly in a host Wasmtime `Store` without mirroring
	/// its linear memory into `js2wasm`'s JS bump heap. Stores larger than 32 MiB
	/// are dropped immediately after copying out the lowered string so OS pages
	/// are reclaimed right away.
	pub fn lower_compartment(
		&mut self,
		mod_id: usize,
		src: &[u8],
		flags: u32,
	) -> Result<(i32, String), String> {
		let module = self
			.modules
			.get(mod_id.checked_sub(1).ok_or("invalid module id")?)
			.ok_or("invalid module id")?
			.clone();

		let (mut store, instance) = match self.lowerer_cache.take() {
			Some((cached_id, s, inst)) if cached_id == mod_id => (s, inst),
			_ => {
				let store_limits = StoreLimitsBuilder::new()
					.memory_size(self.limits.max_memory_bytes)
					.table_elements(self.limits.max_table_elements)
					.instances(self.limits.max_instances)
					.tables(self.limits.max_tables)
					.memories(self.limits.max_memories)
					.build();
				let mut s = Store::new(&self.engine, WasmStoreData { limits: store_limits });
				s.limiter(|state| &mut state.limits);
				s.set_epoch_deadline(self.limits.epoch_deadline);
				s.set_fuel(self.limits.fuel_budget)
					.map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(26 + es.len());
				msg.push_str("wasmtime set_fuel failed: ");
				msg.push_str(&es);
				msg
			})?;
				let inst =
					Instance::new(&mut s, &module, &[]).map_err(|e| format!("instantiate failed: {e:#}"))?;
				(s, inst)
			}
		};

		store
			.set_fuel(self.limits.fuel_budget)
			.map_err(|e| {
				let es = e.to_string();
				let mut msg = String::with_capacity(26 + es.len());
				msg.push_str("wasmtime set_fuel failed: ");
				msg.push_str(&es);
				msg
			})?;

		let memory = instance
			.get_memory(&mut store, "memory")
			.ok_or("lowerer missing memory export")?;
		let lowerer_missing = |name: &str, e: wasmtime::Error| -> String {
			let es = e.to_string();
			let mut msg = String::with_capacity(18 + name.len() + es.len());
			msg.push_str("lowerer missing ");
			msg.push_str(name);
			msg.push_str(": ");
			msg.push_str(&es);
			msg
		};
		let alloc = instance
			.get_typed_func::<i32, i32>(&mut store, "alloc")
			.map_err(|e| lowerer_missing("alloc", e))?;
		let dealloc = instance
			.get_typed_func::<(i32, i32), ()>(&mut store, "dealloc")
			.map_err(|e| lowerer_missing("dealloc", e))?;
		let lower = instance
			.get_typed_func::<(i32, i32, i32), i32>(&mut store, "lower")
			.map_err(|e| lowerer_missing("lower", e))?;
		let out_ptr_fn = instance
			.get_typed_func::<(), i32>(&mut store, "out_ptr")
			.map_err(|e| lowerer_missing("out_ptr", e))?;
		let out_len_fn = instance
			.get_typed_func::<(), i32>(&mut store, "out_len")
			.map_err(|e| lowerer_missing("out_len", e))?;
		let clear_out = instance
			.get_typed_func::<(), ()>(&mut store, "clear_out")
			.ok();

		let len = i32::try_from(src.len()).map_err(|_| "source too large for wasm i32")?;
		let ptr = if len > 0 {
			let p = alloc
				.call(&mut store, len)
				.map_err(|e| {
					let es = format!("{e:#}");
					let mut msg = String::with_capacity(23 + es.len());
					msg.push_str("lowerer alloc trapped: ");
					msg.push_str(&es);
					msg
				})?;
			if p == 0 {
				return Err("lowerer alloc returned 0".to_owned());
			}
			let start = p as usize;
			let end = start + src.len();
			let data = memory.data_mut(&mut store);
			if end > data.len() {
				return Err("lowerer alloc out of bounds".to_owned());
			}
			data[start..end].copy_from_slice(src);
			p
		} else {
			0
		};

		let status_res = lower.call(&mut store, (ptr, len, flags as i32));
		let result = match status_res {
			Ok(status) => {
				let o_ptr = out_ptr_fn.call(&mut store, ()).unwrap_or(0) as usize;
				let o_len = out_len_fn.call(&mut store, ()).unwrap_or(0) as usize;
				let out_text = if o_len > 0 {
					let data = memory.data(&store);
					let end = o_ptr.saturating_add(o_len);
					if end <= data.len() {
						let slice = &data[o_ptr..end];
						match std::str::from_utf8(slice) {
							Ok(s) => s.to_owned(),
							Err(_) => String::from_utf8_lossy(slice).into_owned(),
						}
					} else {
						String::new()
					}
				} else {
					String::new()
				};
				if ptr != 0 {
					let _ = dealloc.call(&mut store, (ptr, len));
				}
				if o_len > 256 * 1024 {
					if let Some(ref clr) = clear_out {
						let _ = clr.call(&mut store, ());
					}
				}
				if status == 0 || status == 1 {
					Ok((status, out_text))
				} else {
					let mut msg = String::with_capacity(46);
					msg.push_str("lowerer returned unexpected status ");
					crate::push_i32_dec(&mut msg, status);
					Err(msg)
				}
			}
			Err(e) => {
				if ptr != 0 {
					let _ = dealloc.call(&mut store, (ptr, len));
				}
				let es = format!("{e:#}");
				let mut msg = String::with_capacity(17 + es.len());
				msg.push_str("lowerer trapped: ");
				msg.push_str(&es);
				Err(msg)
			}
		};

		if memory.data_size(&store) <= 32 * 1024 * 1024 {
			self.lowerer_cache = Some((mod_id, store, instance));
		}
		result
	}

	/// Return tab-separated lines `name\tkind\tparamTypes\tretType` for a compiled module's exports.
	pub fn module_exports_tsv(&self, mod_id: usize) -> Result<String, String> {
		let module = self
			.modules
			.get(mod_id.checked_sub(1).ok_or("invalid module id")?)
			.ok_or("invalid module id")?;
		let mut out = String::with_capacity(256);
		let mut first = true;
		for exp in module.exports() {
			if !first {
				out.push('\n');
			}
			first = false;
			out.push_str(exp.name());
			match exp.ty() {
				ExternType::Func(ft) => {
					out.push_str("\tfunction\t");
					for vt in ft.params() {
						out.push(val_type_code(&vt));
					}
					out.push('\t');
					for vt in ft.results() {
						out.push(val_type_code(&vt));
					}
				}
				ExternType::Memory(_) => out.push_str("\tmemory\t\t"),
				ExternType::Table(tt) => {
					out.push_str(if tt.element().heap_type().is_extern() {
						"\ttable\te\t"
					} else {
						"\ttable\tu\t"
					});
				}
				ExternType::Global(_) => out.push_str("\tglobal\t\t"),
				ExternType::Tag(_) => out.push_str("\ttag\t\t"),
			}
		}
		Ok(out)
	}

	/// Return tab-separated lines `module\tname\tkind` for a compiled module's imports.
	pub fn module_imports_tsv(&self, mod_id: usize) -> Result<String, String> {
		let module = self
			.modules
			.get(mod_id.checked_sub(1).ok_or("invalid module id")?)
			.ok_or("invalid module id")?;
		let mut out = String::with_capacity(256);
		let mut first = true;
		for imp in module.imports() {
			if !first {
				out.push('\n');
			}
			first = false;
			out.push_str(imp.module());
			out.push('\t');
			out.push_str(imp.name());
			out.push('\t');
			out.push_str(match imp.ty() {
				ExternType::Func(_) => "function",
				ExternType::Memory(_) => "memory",
				ExternType::Table(_) => "table",
				ExternType::Global(_) => "global",
				ExternType::Tag(_) => "tag",
			});
		}
		Ok(out)
	}

	/// Return the cached `(data_ptr, byte_len)` view for 1-based `mem_id`.
	#[inline]
	pub(crate) fn ext_mem_view(&self, mem_id: usize) -> Option<(*mut u8, usize)> {
		self.ext_mem_views.get(mem_id.checked_sub(1)?).copied()
	}

	/// Allocate a standalone `WebAssembly.Memory` subject to this session's `StoreLimits`.
	pub fn memory_new(&mut self, initial: u32, maximum: Option<u32>) -> Result<usize, String> {
		let ty = MemoryType::new(initial, maximum).map_err(|e| format!("{e}"))?;
		let mem = Memory::new(&mut self.store, ty).map_err(|e| format!("{e}"))?;
		let ptr = mem.data_ptr(&self.store);
		let len = mem.data_size(&self.store);
		self.memories.push(mem);
		self.ext_mem_views.push((ptr, len));
		Ok(self.memories.len())
	}

	/// Grow a `WebAssembly.Memory` by `delta` pages, subject to `StoreLimits`.
	pub fn memory_grow(&mut self, mem_id: usize, delta: u64) -> Result<u64, String> {
		let idx = mem_id.checked_sub(1).ok_or("invalid memory id")?;
		let mem = *self.memories.get(idx).ok_or("invalid memory id")?;
		let prev = mem.grow(&mut self.store, delta).map_err(|e| format!("{e}"))?;
		let ptr = mem.data_ptr(&self.store);
		let len = mem.data_size(&self.store);
		if self.ext_mem_views.len() <= idx {
			self.ext_mem_views.resize(self.memories.len(), (std::ptr::null_mut(), 0));
		}
		self.ext_mem_views[idx] = (ptr, len);
		Ok(prev)
	}

	/// Allocate a standalone `WebAssembly.Table` (`funcref` or `externref`) subject to `StoreLimits`.
	pub fn table_new(
		&mut self,
		element: &str,
		initial: u32,
		maximum: Option<u32>,
	) -> Result<usize, String> {
		let (ref_ty, init_val) = match element {
			"externref" => (RefType::EXTERNREF, Ref::Extern(None)),
			"anyfunc" | "funcref" => (RefType::FUNCREF, Ref::Func(None)),
			other => {
				let mut msg = String::with_capacity(33 + other.len());
				msg.push_str("unsupported table element type '");
				msg.push_str(other);
				msg.push('\'');
				return Err(msg);
			}
		};
		let ty = TableType::new(ref_ty, initial, maximum).map_err(|e| format!("{e}"))?;
		let tbl = Table::new(&mut self.store, ty, init_val).map_err(|e| format!("{e}"))?;
		self.tables.push(tbl);
		Ok(self.tables.len())
	}

	pub fn table_size(&self, table_id: usize) -> Result<u64, String> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or("invalid table id")?)
			.ok_or("invalid table id")?;
		Ok(tbl.size(&self.store))
	}

	pub fn table_grow(
		&mut self,
		table_id: usize,
		delta: u64,
		init_handle: Option<u32>,
	) -> Result<u64, String> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or("invalid table id")?)
			.ok_or("invalid table id")?;
		let is_extern = tbl.ty(&self.store).element().heap_type().is_extern();
		let mut scope = RootScope::new(&mut self.store);
		let init_ref = if is_extern {
			let h = init_handle.unwrap_or(1);
			Ref::Extern(make_extern_ref(&mut scope, h)?)
		} else {
			Ref::Func(None)
		};
		tbl.grow(&mut scope, delta, init_ref)
			.map_err(|e| format!("{e}"))
	}

	pub fn table_get(&mut self, table_id: usize, index: u64) -> Result<u32, String> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or("invalid table id")?)
			.ok_or("invalid table id")?;
		let mut scope = RootScope::new(&mut self.store);
		match tbl.get(&mut scope, index) {
			Some(Ref::Extern(opt)) => Ok(extern_handle_from_ref(&scope, &opt)),
			Some(Ref::Func(Some(_))) => Ok(1),
			Some(_) => Ok(0),
			None => {
				let mut msg = String::with_capacity(46);
				msg.push_str("table index ");
				crate::push_u64_dec(&mut msg, index);
				msg.push_str(" out of bounds");
				Err(msg)
			}
		}
	}

	pub fn table_func_sig(&mut self, table_id: usize, index: u64) -> Result<String, String> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or("invalid table id")?)
			.ok_or("invalid table id")?;
		let mut scope = RootScope::new(&mut self.store);
		match tbl.get(&mut scope, index) {
			Some(Ref::Func(Some(func))) => {
				let ft = func.ty(&scope);
				let mut out = String::with_capacity(ft.params().len() + ft.results().len() + 1);
				for vt in ft.params() {
					out.push(val_type_code(&vt));
				}
				out.push('\t');
				for vt in ft.results() {
					out.push(val_type_code(&vt));
				}
				Ok(out)
			}
			Some(_) => {
				let mut msg = String::with_capacity(52);
				msg.push_str("table entry ");
				crate::push_u64_dec(&mut msg, index);
				msg.push_str(" is not a function");
				Err(msg)
			}
			None => {
				let mut msg = String::with_capacity(46);
				msg.push_str("table index ");
				crate::push_u64_dec(&mut msg, index);
				msg.push_str(" out of bounds");
				Err(msg)
			}
		}
	}

	pub unsafe fn call_table_func(
		&mut self,
		vmctx: *mut VmContext,
		table_id: usize,
		index: u64,
		arg_elems: &[String],
	) -> Result<WasmCallResult, (String, String)> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Table id".to_owned())
			})?)
			.ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Table id".to_owned())
			})?;
		let func = {
			let mut scope = RootScope::new(&mut self.store);
			match tbl.get(&mut scope, index) {
				Some(Ref::Func(Some(f))) => f,
				Some(_) => {
					let mut msg = String::with_capacity(52);
					msg.push_str("table entry ");
					crate::push_u64_dec(&mut msg, index);
					msg.push_str(" is not a function");
					return Err(("TypeError".to_owned(), msg));
				}
				None => {
					let mut msg = String::with_capacity(46);
					msg.push_str("table index ");
					crate::push_u64_dec(&mut msg, index);
					msg.push_str(" out of bounds");
					return Err(("RangeError".to_owned(), msg));
				}
			}
		};
		let inst_id = self.table_owners.get(&table_id).copied().unwrap_or(0);
		unsafe {
			self.call_func_inner(
				vmctx,
				inst_id,
				func,
				|| {
					let mut msg = String::with_capacity(51);
					msg.push_str("table=");
					crate::push_u64_dec(&mut msg, table_id as u64);
					msg.push_str(" idx=");
					crate::push_u64_dec(&mut msg, index);
					msg
				},
				arg_elems,
			)
		}
	}

	pub fn table_set(&mut self, table_id: usize, index: u64, handle: u32) -> Result<(), String> {
		let tbl = *self
			.tables
			.get(table_id.checked_sub(1).ok_or("invalid table id")?)
			.ok_or("invalid table id")?;
		let is_extern = tbl.ty(&self.store).element().heap_type().is_extern();
		let mut scope = RootScope::new(&mut self.store);
		let val = if is_extern {
			Ref::Extern(make_extern_ref(&mut scope, handle)?)
		} else {
			Ref::Func(None)
		};
		tbl.set(&mut scope, index, val).map_err(|e| format!("{e}"))
	}

	/// Allocate a standalone `WebAssembly.Global`.
	pub fn global_new(&mut self, vtype: &str, mutable: bool, init: f64) -> Result<usize, String> {
		let mutability = if mutable {
			Mutability::Var
		} else {
			Mutability::Const
		};
		let (vt, val) = match vtype {
			"i32" => (ValType::I32, Val::I32(init as i32)),
			"i64" => (ValType::I64, Val::I64(init as i64)),
			"f32" => (ValType::F32, Val::F32((init as f32).to_bits())),
			"f64" => (ValType::F64, Val::F64(init.to_bits())),
			other => {
				let mut msg = String::with_capacity(32 + other.len());
				msg.push_str("unsupported global value type '");
				msg.push_str(other);
				msg.push('\'');
				return Err(msg);
			}
		};
		let g = Global::new(&mut self.store, GlobalType::new(vt, mutability), val)
			.map_err(|e| format!("{e}"))?;
		self.globals.push(g);
		Ok(self.globals.len())
	}

	pub fn global_get(&mut self, global_id: usize) -> Result<f64, String> {
		let g = *self
			.globals
			.get(global_id.checked_sub(1).ok_or("invalid global id")?)
			.ok_or("invalid global id")?;
		Ok(wasm_val_to_f64(&g.get(&mut self.store)))
	}

	/// Instantiate a compiled module with the provided import spec entries:
	/// `[module_name, field_name, kind, id_or_val]`.
	pub fn instantiate(
		&mut self,
		mod_id: usize,
		import_spec_json: &str,
	) -> Result<usize, (String, String)> {
		let module = self
			.modules
			.get(mod_id.checked_sub(1).ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Module id".to_owned())
			})?)
			.ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Module id".to_owned())
			})?
			.clone();

		// Parse import spec array: [[mod, name, kind, id], ...]
		let mut import_map: HashMap<String, (String, f64)> = HashMap::new();
		let mut imported_mem_ids: Vec<usize> = Vec::new();
		let mut imported_table_ids: Vec<usize> = Vec::new();
		let next_inst_id = self.instances.len() + 1;
		if let Some(entries) = parse_json_array_elements(import_spec_json) {
			for entry in entries {
				if let Some(fields) = parse_json_array_elements(&entry)
					&& fields.len() >= 4
				{
					let m = unquote_json(&fields[0]);
					let n = unquote_json(&fields[1]);
					let k = unquote_json(&fields[2]);
					let v = fields[3].trim().parse::<f64>().unwrap_or(0.0);
					let mut key = String::with_capacity(m.len() + 1 + n.len());
					key.push_str(&m);
					key.push('\0');
					key.push_str(&n);
					import_map.insert(key, (k, v));
				}
			}
		}

		let mut externs: Vec<Extern> = Vec::new();
		let mut key_buf = String::new();
		for imp in module.imports() {
			key_buf.clear();
			key_buf.reserve(imp.module().len() + 1 + imp.name().len());
			key_buf.push_str(imp.module());
			key_buf.push('\0');
			key_buf.push_str(imp.name());
			let Some((kind, id_or_val)) = import_map.get(&key_buf) else {
				let m = imp.module();
				let n = imp.name();
				let mut msg = String::with_capacity(16 + m.len() + n.len());
				msg.push_str("missing import ");
				msg.push_str(m);
				msg.push('.');
				msg.push_str(n);
				return Err(("LinkError".to_owned(), msg));
			};
			match imp.ty() {
				ExternType::Func(ft) => {
					if kind != "function" {
						let m = imp.module();
						let n = imp.name();
						let mut msg = String::with_capacity(27 + m.len() + n.len());
						msg.push_str("import ");
						msg.push_str(m);
						msg.push('.');
						msg.push_str(n);
						msg.push_str(" must be a function");
						return Err(("LinkError".to_owned(), msg));
					}
					let cb_id = *id_or_val as u64;
					let param_types_str: String = ft.params().map(|vt| val_type_code(&vt)).collect();
					let ret_type_str: &'static str = ft
						.results()
						.next()
						.map(|vt| val_type_code(&vt))
						.unwrap_or("");
					let result_types: Vec<ValType> = ft.results().collect();
					let func = Func::new(&mut self.store, ft, move |mut caller, params, results| {
						let sess_ptr = ACTIVE_WASM_SESSION.get();
						if sess_ptr.is_null() {
							return Err(wasmtime::Error::msg(
								"no active Js2wasmSession for Wasm host import",
							));
						}
						let vmctx = unsafe { (*sess_ptr).vmctx_mut_ptr() };
						// O(1) refresh of cached Wasmtime linear memory pointers/lengths before
						// entering JS host imports (handles any in-Wasm `memory.grow` without copying).
						unsafe {
							let rt = (*sess_ptr).wasm_runtime_mut();
							refresh_ext_mem_views_with_ctx(
								vmctx,
								&rt.memories,
								&mut rt.ext_mem_views,
								&mut rt.memory_buffers,
								&rt.instance_memories,
								next_inst_id,
								&caller,
							);
						}
						let mut args_json = String::with_capacity(
							param_types_str.len() + ret_type_str.len() + params.len() * 12 + 24,
						);
						args_json.push('[');
						crate::push_u64_dec(&mut args_json, cb_id as u64);
						args_json.push_str(",\"");
						args_json.push_str(&param_types_str);
						args_json.push_str("\",\"");
						args_json.push_str(&ret_type_str);
						args_json.push_str("\",\"[");
						for (i, p) in params.iter().enumerate() {
							if i > 0 {
								args_json.push(',');
							}
							match p {
								Val::ExternRef(opt) => {
									crate::push_u64_dec(
										&mut args_json,
										extern_handle_from_ref(&caller, opt) as u64,
									);
								}
								_ => push_wasm_val_json(&mut args_json, p),
							}
						}
						args_json.push_str("]\"]");
						let call_res = unsafe {
							(*sess_ptr)
								.invoke_global_closure_for_wasm("__wasm_dispatch_import", &args_json)
						};
						let ret_json = call_res.map_err(wasmtime::Error::msg)?;
						if !results.is_empty() && !result_types.is_empty() {
							results[0] =
								json_to_wasm_val_in_store(&mut caller, &ret_json, &result_types[0])
									.map_err(wasmtime::Error::msg)?;
						}
						Ok(())
					});
					externs.push(Extern::Func(func));
				}
				ExternType::Memory(_) => {
					let mem_id = *id_or_val as usize;
					let mem = *self
						.memories
						.get(mem_id.checked_sub(1).ok_or_else(|| {
							("LinkError".to_owned(), "invalid memory import id".to_owned())
						})?)
						.ok_or_else(|| {
							("LinkError".to_owned(), "invalid memory import id".to_owned())
						})?;
					imported_mem_ids.push(mem_id);
					externs.push(Extern::Memory(mem));
				}
				ExternType::Table(_) => {
					let tbl_id = *id_or_val as usize;
					let tbl = *self
						.tables
						.get(tbl_id.checked_sub(1).ok_or_else(|| {
							("LinkError".to_owned(), "invalid table import id".to_owned())
						})?)
						.ok_or_else(|| {
							("LinkError".to_owned(), "invalid table import id".to_owned())
						})?;
					imported_table_ids.push(tbl_id);
					externs.push(Extern::Table(tbl));
				}
				ExternType::Global(gt) => {
					if kind == "global_id" {
						let gid = *id_or_val as usize;
						let g = *self
							.globals
							.get(gid.checked_sub(1).ok_or_else(|| {
								("LinkError".to_owned(), "invalid global import id".to_owned())
							})?)
							.ok_or_else(|| {
								("LinkError".to_owned(), "invalid global import id".to_owned())
							})?;
						externs.push(Extern::Global(g));
					} else {
						let val = f64_to_wasm_val(*id_or_val, gt.content());
						let g = Global::new(&mut self.store, gt, val)
							.map_err(|e| ("LinkError".to_owned(), format!("{e}")))?;
						externs.push(Extern::Global(g));
					}
				}
				ExternType::Tag(_) => {
					let m = imp.module();
					let n = imp.name();
					let mut msg = String::with_capacity(24 + m.len() + n.len());
					msg.push_str("unsupported tag import ");
					msg.push_str(m);
					msg.push('.');
					msg.push_str(n);
					return Err(("LinkError".to_owned(), msg));
				}
			}
		}

		// Pre-register imported memories before Instance::new so a Wasm `start`
		// function calling a host import only syncs this instance's memories.
		self.instance_memories.insert(next_inst_id, imported_mem_ids);
		let instance = match Instance::new(&mut self.store, &module, &externs) {
			Ok(inst) => inst,
			Err(e) => {
				self.instance_memories.remove(&next_inst_id);
				let msg = format!("{e}");
				let err_name = if msg.contains("memory") || msg.contains("limit") || msg.contains("exceed")
				{
					"RangeError"
				} else {
					"LinkError"
				};
				return Err((err_name.to_owned(), msg));
			}
		};
		self.instances.push(instance);
		let inst_id = self.instances.len();
		debug_assert_eq!(inst_id, next_inst_id);
		for tbl_id in imported_table_ids {
			match self.table_owners.entry(tbl_id) {
				std::collections::hash_map::Entry::Vacant(e) => {
					e.insert(inst_id);
				}
				std::collections::hash_map::Entry::Occupied(mut e) => {
					if *e.get() != inst_id {
						*e.get_mut() = 0;
					}
				}
			}
		}
		Ok(inst_id)
	}

	/// Register an instance's exported memory and return its 1-based `mem_id`.
	pub fn instance_export_memory(&mut self, inst_id: usize, name: &str) -> Result<usize, String> {
		let inst = *self
			.instances
			.get(inst_id.checked_sub(1).ok_or("invalid instance id")?)
			.ok_or("invalid instance id")?;
		let mem = inst
			.get_memory(&mut self.store, name)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(26 + name.len());
				msg.push_str("memory export '");
				msg.push_str(name);
				msg.push_str("' not found");
				msg
			})?;
		let ptr = mem.data_ptr(&self.store);
		let len = mem.data_size(&self.store);
		self.memories.push(mem);
		self.ext_mem_views.push((ptr, len));
		let mem_id = self.memories.len();
		let entry = self.instance_memories.entry(inst_id).or_default();
		if !entry.contains(&mem_id) {
			entry.push(mem_id);
		}
		Ok(mem_id)
	}

	/// Register an instance's exported table and return its 1-based `table_id`.
	pub fn instance_export_table(&mut self, inst_id: usize, name: &str) -> Result<usize, String> {
		let inst = *self
			.instances
			.get(inst_id.checked_sub(1).ok_or("invalid instance id")?)
			.ok_or("invalid instance id")?;
		let tbl = inst
			.get_table(&mut self.store, name)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(25 + name.len());
				msg.push_str("table export '");
				msg.push_str(name);
				msg.push_str("' not found");
				msg
			})?;
		self.tables.push(tbl);
		let table_id = self.tables.len();
		self.table_owners.insert(table_id, inst_id);
		Ok(table_id)
	}

	/// Register an instance's exported global and return its 1-based `global_id`.
	pub fn instance_export_global(&mut self, inst_id: usize, name: &str) -> Result<usize, String> {
		let inst = *self
			.instances
			.get(inst_id.checked_sub(1).ok_or("invalid instance id")?)
			.ok_or("invalid instance id")?;
		let glb = inst
			.get_global(&mut self.store, name)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(26 + name.len());
				msg.push_str("global export '");
				msg.push_str(name);
				msg.push_str("' not found");
				msg
			})?;
		self.globals.push(glb);
		Ok(self.globals.len())
	}

	/// O(1) refresh of cached Wasmtime linear memory pointers/lengths after a Wasm call.
	unsafe fn refresh_ext_mem_views(&mut self, vmctx: *mut VmContext, inst_id: usize) {
		unsafe {
			refresh_ext_mem_views_with_ctx(
				vmctx,
				&self.memories,
				&mut self.ext_mem_views,
				&mut self.memory_buffers,
				&self.instance_memories,
				inst_id,
				&self.store,
			);
		}
	}

	/// Allocate a zero-copy 16-byte external-backed JS `ArrayBuffer` header
	/// (`[tag=7, byte_len, data_ptr=0, ext_mem_id=mem_id]`) for `mem_id`,
	/// detaching any previous `ArrayBuffer` header for the same memory.
	unsafe fn allocate_memory_buffer(&mut self, vmctx: *mut VmContext, mem_id: usize) -> Option<i64> {
		let idx = mem_id.checked_sub(1)?;
		let mem = *self.memories.get(idx)?;
		if let Some((old_ab_addr, _)) = self.memory_buffers.remove(&mem_id) {
			unsafe { detach_js_arraybuf(vmctx, old_ab_addr) };
		}
		let ptr = mem.data_ptr(&self.store);
		let byte_len = mem.data_size(&self.store);
		if self.ext_mem_views.len() <= idx {
			self.ext_mem_views.resize(self.memories.len(), (std::ptr::null_mut(), 0));
		}
		self.ext_mem_views[idx] = (ptr, byte_len);
		let (tagged_val, ab_addr) = unsafe { alloc_ext_js_arraybuf(vmctx, byte_len, mem_id) }?;
		self.memory_buffers.insert(mem_id, (ab_addr, byte_len));
		Some(tagged_val)
	}

	/// Call an exported function on `inst_id` with JSON-encoded arguments.
	pub unsafe fn call_export(
		&mut self,
		vmctx: *mut VmContext,
		inst_id: usize,
		export_name: &str,
		arg_elems: &[String],
	) -> Result<WasmCallResult, (String, String)> {
		let inst = *self
			.instances
			.get(inst_id.checked_sub(1).ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Instance id".to_owned())
			})?)
			.ok_or_else(|| {
				("TypeError".to_owned(), "invalid WebAssembly.Instance id".to_owned())
			})?;
		let func = inst
			.get_func(&mut self.store, export_name)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(28 + export_name.len());
				msg.push_str("export '");
				msg.push_str(export_name);
				msg.push_str("' is not a function");
				(
					"TypeError".to_owned(),
					msg,
				)
			})?;
		unsafe {
			self.call_func_inner(
				vmctx,
				inst_id,
				func,
				|| {
					let mut msg = String::with_capacity(33 + export_name.len());
					msg.push_str("inst=");
					crate::push_u64_dec(&mut msg, inst_id as u64);
					msg.push_str(" export=");
					msg.push_str(export_name);
					msg
				},
				arg_elems,
			)
		}
	}

	unsafe fn call_func_inner(
		&mut self,
		vmctx: *mut VmContext,
		inst_id: usize,
		func: Func,
		label: impl FnOnce() -> String,
		arg_elems: &[String],
	) -> Result<WasmCallResult, (String, String)> {
		let ft = func.ty(&self.store);

		// Refuel on top-level calls so multi-module workloads (vdomCore, scopedCss,
		// lowerer) do not exhaust a one-shot session counter; nested re-entrant calls
		// keep sharing the outer budget so call/import loops still trap.
		if self.call_depth == 0 {
			let _ = self.store.set_fuel(self.limits.fuel_budget);
		}
		self.call_depth += 1;

		let call_out: Result<WasmCallResult, wasmtime::Error> = {
			let mut scope = RootScope::new(&mut self.store);
			let param_count = ft.params().len();
			let result_count = ft.results().len();
			let mut params_stack: [Val; 4] = [const { Val::I32(0) }; 4];
			let mut params_heap: Vec<Val>;
			let params: &mut [Val] = if param_count <= 4 {
				for (idx, vt) in ft.params().enumerate() {
					let raw = arg_elems.get(idx).map(String::as_str).unwrap_or("0");
					params_stack[idx] = json_to_wasm_val_in_store(&mut scope, raw, &vt)
						.map_err(|e| ("RuntimeError".to_owned(), e))?;
				}
				&mut params_stack[..param_count]
			} else {
				params_heap = Vec::with_capacity(param_count);
				for (idx, vt) in ft.params().enumerate() {
					let raw = arg_elems.get(idx).map(String::as_str).unwrap_or("0");
					let v = json_to_wasm_val_in_store(&mut scope, raw, &vt)
						.map_err(|e| ("RuntimeError".to_owned(), e))?;
					params_heap.push(v);
				}
				&mut params_heap
			};
			let mut results_stack: [Val; 2] = [const { Val::I32(0) }; 2];
			let mut results_heap: Vec<Val>;
			let results: &mut [Val] = if result_count <= 2 {
				for (idx, vt) in ft.results().enumerate() {
					results_stack[idx] = zero_wasm_val(&vt);
				}
				&mut results_stack[..result_count]
			} else {
				results_heap = ft.results().map(|vt| zero_wasm_val(&vt)).collect();
				&mut results_heap
			};
			func.call(&mut scope, params, results).map(|()| {
				if results.is_empty() {
					WasmCallResult::Void
				} else if results.len() == 1 {
					let n = match &results[0] {
						Val::ExternRef(opt) => extern_handle_from_ref(&scope, opt) as f64,
						other => wasm_val_to_f64(other),
					};
					WasmCallResult::Single(n)
				} else {
					let mut out = String::with_capacity(results.len() * 12 + 2);
					out.push('[');
					for (i, v) in results.iter().enumerate() {
						if i > 0 {
							out.push(',');
						}
						match v {
							Val::ExternRef(opt) => {
								crate::push_u64_dec(
									&mut out,
									extern_handle_from_ref(&scope, opt) as u64,
								);
							}
							other => push_wasm_val_json(&mut out, other),
						}
					}
					out.push(']');
					WasmCallResult::MultiJson(out)
				}
			})
		};

		unsafe { self.refresh_ext_mem_views(vmctx, inst_id) };
		self.call_depth -= 1;

		match call_out {
			Ok(v) => Ok(v),
			Err(err) => {
				let label = label();
				if let Some(trap) = err.downcast_ref::<Trap>() {
					let (name, msg) = match trap {
						Trap::OutOfFuel => {
							let mut msg = String::with_capacity(46 + label.len());
							msg.push_str("wasm trap: all fuel consumed by WebAssembly (");
							msg.push_str(&label);
							msg.push(')');
							("RuntimeError".to_owned(), msg)
						}
						Trap::Interrupt => {
							let mut msg = String::with_capacity(53 + label.len());
							msg.push_str("wasm trap: execution interrupted by epoch deadline (");
							msg.push_str(&label);
							msg.push(')');
							("TerminationError".to_owned(), msg)
						}
						other => (
							"RuntimeError".to_owned(),
							format!("wasm trap: {other} ({label})"),
						),
					};
					return Err((name, msg));
				}
				Err(("RuntimeError".to_owned(), format!("{err} ({label})")))
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Thread-local active session guard (mirrors coro.rs pattern)
// ---------------------------------------------------------------------------

thread_local! {
	static ACTIVE_WASM_SESSION: Cell<*mut Js2wasmSession> = const { Cell::new(std::ptr::null_mut()) };
}

pub(crate) struct ActiveWasmSessionGuard {
	prev: *mut Js2wasmSession,
}

impl ActiveWasmSessionGuard {
	pub(crate) fn enter(sess: *mut Js2wasmSession) -> Self {
		let prev = ACTIVE_WASM_SESSION.replace(sess);
		Self { prev }
	}
}

impl Drop for ActiveWasmSessionGuard {
	fn drop(&mut self) {
		ACTIVE_WASM_SESSION.set(self.prev);
	}
}

pub(crate) fn active_session_ptr() -> *mut Js2wasmSession {
	ACTIVE_WASM_SESSION.get()
}

// ---------------------------------------------------------------------------
// Host dispatch hooks called from runtime.rs (`__wasm_*`)
// ---------------------------------------------------------------------------

unsafe fn raise_wasm_error(vmctx: *mut VmContext, name: &str, message: &str) -> i64 {
	if !vmctx.is_null() {
		let ctx = unsafe { &mut *vmctx };
		let code = if name == "TerminationError" {
			TRAP_TERMINATED
		} else {
			1
		};
		ctx.trapped.store(code, Ordering::Release);
		let host = unsafe { &mut *ctx.host };
		host.error = Some(JsError {
			name: name.to_owned(),
			message: message.to_owned(),
			loc_idx: -1,
		});
	}
	VAL_UNDEF
}

/// Handle `__wasm_*` host calls from Cranelift-JITted guest JS (`env::global_call`).
pub(crate) unsafe fn maybe_handle_wasm_call(
	vmctx: *mut VmContext,
	name: &str,
	arg0: i64,
	arg1: i64,
) -> Option<i64> {
	if !name.starts_with("__wasm_") {
		return None;
	}
	let sess_ptr = ACTIVE_WASM_SESSION.get();
	if sess_ptr.is_null() {
		return Some(unsafe {
			raise_wasm_error(vmctx, "RuntimeError", "no active WebAssembly runtime session")
		});
	}
	let rt = unsafe { (*sess_ptr).wasm_runtime_mut() };

	match name {
		"__wasm_take_error" => {
			let msg = match rt.take_last_error() {
				Some((kind, m)) => {
					let mut out = String::with_capacity(kind.len() + 1 + m.len());
					out.push_str(&kind);
					out.push('\t');
					out.push_str(&m);
					out
				}
				None => String::new(),
			};
			Some(unsafe { alloc_js_str(vmctx, &msg) }.unwrap_or(VAL_UNDEF))
		}
		"__wasm_validate" => {
			let bytes = unsafe { decode_binary_arg(vmctx, arg0) };
			Some(if rt.validate(&bytes) {
				VAL_TRUE
			} else {
				VAL_FALSE
			})
		}
		"__wasm_compile" => {
			let bytes = unsafe { decode_binary_arg(vmctx, arg0) };
			match rt.compile(&bytes) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					let msg = if bytes.is_empty() {
						const HEX: &[u8; 16] = b"0123456789abcdef";
						let tag = ((arg0 as u64) >> 32) as u32;
						let mut msg = String::with_capacity(e.len() + 30);
						msg.push_str(&e);
						msg.push_str(" (input_len=0, tag=0x");
						for i in (0..8).rev() {
							msg.push(HEX[((tag >> (i * 4)) & 0xf) as usize] as char);
						}
						msg.push(')');
						msg
					} else {
						e
					};
					rt.set_last_error("CompileError", &msg);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_lower_compartment" => {
			let packed = f64::from_bits(arg0 as u64) as usize;
			let flags = (packed & 1) as u32;
			let src = unsafe { format_js_val(vmctx, arg1) };
			let allow_sloppy = (flags & 1) != 0;
			let lowered = lowerer::lower_compartment_script(&src, allow_sloppy);
			drop(src);
			match lowered {
				lowerer::LowerResult::Lowered(code) => {
					if let Some(v) = unsafe { alloc_js_str(vmctx, &code) } {
						Some(v)
					} else {
						rt.set_last_error("LowerOOM", "alloc_js_str failed");
						Some(VAL_NULL)
					}
				}
				lowerer::LowerResult::Bailout(reason) => {
					rt.set_last_error("LowerBailout", reason);
					Some(VAL_NULL)
				}
			}
		}
		"__wasm_module_exports" => {
			let mod_id = f64::from_bits(arg0 as u64) as usize;
			match rt.module_exports_tsv(mod_id) {
				Ok(tsv) => Some(unsafe { alloc_js_str(vmctx, &tsv) }.unwrap_or(VAL_UNDEF)),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(VAL_UNDEF)
				}
			}
		}
		"__wasm_module_imports" => {
			let mod_id = f64::from_bits(arg0 as u64) as usize;
			match rt.module_imports_tsv(mod_id) {
				Ok(tsv) => Some(unsafe { alloc_js_str(vmctx, &tsv) }.unwrap_or(VAL_UNDEF)),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(VAL_UNDEF)
				}
			}
		}
		"__wasm_memory_new" => {
			let init_pages = f64::from_bits(arg0 as u64) as u32;
			let max_raw = f64::from_bits(arg1 as u64);
			let max_pages = if max_raw >= 0.0 && max_raw.is_finite() {
				Some(max_raw as u32)
			} else {
				None
			};
			match rt.memory_new(init_pages, max_pages) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("RangeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_memory_grow" => {
			let mem_id = f64::from_bits(arg0 as u64) as usize;
			let delta = f64::from_bits(arg1 as u64) as u64;
			match rt.memory_grow(mem_id, delta) {
				Ok(prev) => {
					if let Some((old_ab_addr, _)) = rt.memory_buffers.remove(&mem_id) {
						unsafe { detach_js_arraybuf(vmctx, old_ab_addr) };
					}
					Some(f64::to_bits(prev as f64) as i64)
				}
				Err(e) => {
					rt.set_last_error("RangeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_memory_buffer" => {
			let mem_id = f64::from_bits(arg0 as u64) as usize;
			match unsafe { rt.allocate_memory_buffer(vmctx, mem_id) } {
				Some(val) => Some(val),
				None => {
					rt.set_last_error("RangeError", "failed to allocate memory buffer view");
					Some(VAL_UNDEF)
				}
			}
		}
		"__wasm_memory_byte_len" => {
			let mem_id = f64::from_bits(arg0 as u64) as usize;
			let sz = mem_id
				.checked_sub(1)
				.and_then(|idx| rt.memories.get(idx))
				.map(|m| m.data_size(&rt.store))
				.unwrap_or(0);
			Some(f64::to_bits(sz as f64) as i64)
		}
		"__wasm_table_new" => {
			let (elem, init_len, max_len) = if ((arg0 as u64) >> 32) as u32 == TAG_HI_STR {
				let raw = unsafe { format_js_val(vmctx, arg0) };
				let elems = parse_json_array_elements(&raw).unwrap_or_default();
				let e = elems
					.first()
					.map(|s| unquote_json(s))
					.unwrap_or_else(|| "funcref".to_owned());
				let init = elems
					.get(1)
					.and_then(|s| s.trim().parse::<f64>().ok())
					.unwrap_or(0.0) as u32;
				let max_raw = elems
					.get(2)
					.and_then(|s| s.trim().parse::<f64>().ok())
					.unwrap_or(-1.0);
				let max = if max_raw >= 0.0 && max_raw.is_finite() {
					Some(max_raw as u32)
				} else {
					None
				};
				(e, init, max)
			} else {
				let init = f64::from_bits(arg0 as u64) as u32;
				let max_raw = f64::from_bits(arg1 as u64);
				let max = if max_raw >= 0.0 && max_raw.is_finite() {
					Some(max_raw as u32)
				} else {
					None
				};
				("funcref".to_owned(), init, max)
			};
			match rt.table_new(&elem, init_len, max_len) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("RangeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_table_size" => {
			let tbl_id = f64::from_bits(arg0 as u64) as usize;
			match rt.table_size(tbl_id) {
				Ok(sz) => Some(f64::to_bits(sz as f64) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_table_grow" => {
			let tbl_id = f64::from_bits(arg0 as u64) as usize;
			let (delta, init_handle) = if ((arg1 as u64) >> 32) as u32 == TAG_HI_STR {
				let raw = unsafe { format_js_val(vmctx, arg1) };
				let elems = parse_json_array_elements(&raw).unwrap_or_default();
				let d = elems
					.first()
					.and_then(|s| s.trim().parse::<f64>().ok())
					.unwrap_or(0.0) as u64;
				let h = elems
					.get(1)
					.and_then(|s| s.trim().parse::<f64>().ok())
					.map(|v| v as u32);
				(d, h)
			} else {
				(f64::from_bits(arg1 as u64) as u64, None)
			};
			match rt.table_grow(tbl_id, delta, init_handle) {
				Ok(prev) => Some(f64::to_bits(prev as f64) as i64),
				Err(e) => {
					rt.set_last_error("RangeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_table_get" => {
			let tbl_id = f64::from_bits(arg0 as u64) as usize;
			let idx = f64::from_bits(arg1 as u64) as u64;
			match rt.table_get(tbl_id, idx) {
				Ok(handle) => Some(f64::to_bits(handle as f64) as i64),
				Err(e) => {
					rt.set_last_error("RangeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_table_func_sig" => {
			let tbl_id = f64::from_bits(arg0 as u64) as usize;
			let idx = f64::from_bits(arg1 as u64) as u64;
			match rt.table_func_sig(tbl_id, idx) {
				Ok(sig) => Some(unsafe { alloc_js_str(vmctx, &sig) }.unwrap_or(VAL_UNDEF)),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(VAL_UNDEF)
				}
			}
		}
		"__wasm_table_call" => {
			let raw = if ((arg0 as u64) >> 32) as u32 == TAG_HI_STR {
				unsafe { format_js_val(vmctx, arg0) }
			} else {
				unsafe { encode_val_json(vmctx, arg0) }
			};
			let elems = parse_json_array_elements(&raw).unwrap_or_default();
			if elems.len() < 2 {
				rt.set_last_error("TypeError", "__wasm_table_call requires [tblId, idx, ...]");
				return Some(VAL_UNDEF);
			}
			let tbl_id = elems[0].trim().parse::<usize>().unwrap_or(0);
			let idx = elems[1].trim().parse::<u64>().unwrap_or(0);
			let fn_args = &elems[2..];
			match unsafe { rt.call_table_func(vmctx, tbl_id, idx, fn_args) } {
				Ok(WasmCallResult::Void) => Some(VAL_UNDEF),
				Ok(WasmCallResult::Single(v)) => Some(f64::to_bits(v) as i64),
				Ok(WasmCallResult::MultiJson(json)) => {
					Some(unsafe { alloc_js_str(vmctx, &json) }.unwrap_or(VAL_UNDEF))
				}
				Err((err_name, msg)) => {
					if err_name == "TerminationError" {
						Some(unsafe { raise_wasm_error(vmctx, &err_name, &msg) })
					} else {
						rt.set_last_error(&err_name, &msg);
						Some(VAL_UNDEF)
					}
				}
			}
		}
		"__wasm_table_set" => {
			let tbl_id = f64::from_bits(arg0 as u64) as usize;
			let raw = unsafe { format_js_val(vmctx, arg1) };
			let elems = parse_json_array_elements(&raw).unwrap_or_default();
			let idx = elems
				.first()
				.and_then(|s| s.trim().parse::<f64>().ok())
				.unwrap_or(0.0) as u64;
			let handle = elems
				.get(1)
				.and_then(|s| s.trim().parse::<f64>().ok())
				.unwrap_or(0.0) as u32;
			if let Err(e) = rt.table_set(tbl_id, idx, handle) {
				rt.set_last_error("RangeError", &e);
			}
			Some(VAL_UNDEF)
		}
		"__wasm_global_new" => {
			let raw = unsafe { format_js_val(vmctx, arg0) };
			let elems = parse_json_array_elements(&raw).unwrap_or_default();
			let vtype = elems.first().map(|s| unquote_json(s)).unwrap_or_else(|| "i32".to_owned());
			let mutable = elems.get(1).and_then(|s| s.parse::<i32>().ok()).unwrap_or(0) != 0;
			let init = elems.get(2).and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
			match rt.global_new(&vtype, mutable, init) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_global_get" => {
			let gid = f64::from_bits(arg0 as u64) as usize;
			match rt.global_get(gid) {
				Ok(v) => Some(f64::to_bits(v) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(VAL_UNDEF)
				}
			}
		}
		"__wasm_instantiate" => {
			let mod_id = f64::from_bits(arg0 as u64) as usize;
			let spec_json = if arg1 == VAL_UNDEF {
				"[]".to_owned()
			} else {
				unsafe { format_js_val(vmctx, arg1) }
			};
			match rt.instantiate(mod_id, &spec_json) {
				Ok(inst_id) => Some(f64::to_bits(inst_id as f64) as i64),
				Err((err_name, msg)) => {
					if err_name == "TerminationError" {
						Some(unsafe { raise_wasm_error(vmctx, &err_name, &msg) })
					} else {
						rt.set_last_error(&err_name, &msg);
						Some(f64::to_bits(-1.0) as i64)
					}
				}
			}
		}
		"__wasm_instance_export_memory" => {
			let inst_id = f64::from_bits(arg0 as u64) as usize;
			let exp_name = unsafe { format_js_val(vmctx, arg1) };
			match rt.instance_export_memory(inst_id, &exp_name) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_instance_export_table" => {
			let inst_id = f64::from_bits(arg0 as u64) as usize;
			let exp_name = unsafe { format_js_val(vmctx, arg1) };
			match rt.instance_export_table(inst_id, &exp_name) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_instance_export_global" => {
			let inst_id = f64::from_bits(arg0 as u64) as usize;
			let exp_name = unsafe { format_js_val(vmctx, arg1) };
			match rt.instance_export_global(inst_id, &exp_name) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => {
					rt.set_last_error("TypeError", &e);
					Some(f64::to_bits(-1.0) as i64)
				}
			}
		}
		"__wasm_call_export" => {
			let raw = if ((arg0 as u64) >> 32) as u32 == TAG_HI_STR {
				unsafe { format_js_val(vmctx, arg0) }
			} else {
				unsafe { encode_val_json(vmctx, arg0) }
			};
			let elems = parse_json_array_elements(&raw).unwrap_or_default();
			if elems.len() < 2 {
				rt.set_last_error("TypeError", "__wasm_call_export requires [instId, name, ...]");
				return Some(VAL_UNDEF);
			}
			let inst_id = elems[0].trim().parse::<usize>().unwrap_or(0);
			let exp_name = unquote_json(&elems[1]);
			let fn_args = &elems[2..];
			match unsafe { rt.call_export(vmctx, inst_id, &exp_name, fn_args) } {
				Ok(WasmCallResult::Void) => Some(VAL_UNDEF),
				Ok(WasmCallResult::Single(v)) => Some(f64::to_bits(v) as i64),
				Ok(WasmCallResult::MultiJson(json)) => {
					Some(unsafe { alloc_js_str(vmctx, &json) }.unwrap_or(VAL_UNDEF))
				}
				Err((err_name, msg)) => {
					if err_name == "TerminationError" {
						Some(unsafe { raise_wasm_error(vmctx, &err_name, &msg) })
					} else {
						rt.set_last_error(&err_name, &msg);
						Some(VAL_UNDEF)
					}
				}
			}
		}
		_ => None,
	}
}

/// Handle `__wasm_*` when routed via `host_global_call_n` (e.g. packed JSON array string).
pub(crate) unsafe fn maybe_handle_wasm_call_n(
	vmctx: *mut VmContext,
	name: &str,
	args: &[String],
) -> Option<i64> {
	if !name.starts_with("__wasm_") {
		return None;
	}
	let sess_ptr = ACTIVE_WASM_SESSION.get();
	if sess_ptr.is_null() {
		return Some(unsafe {
			raise_wasm_error(vmctx, "RuntimeError", "no active WebAssembly runtime session")
		});
	}
	let rt = unsafe { (*sess_ptr).wasm_runtime_mut() };

	match name {
		"__wasm_call_export" => {
			if args.len() < 2 {
				return Some(unsafe {
					raise_wasm_error(vmctx, "TypeError", "__wasm_call_export requires [instId, name, ...]")
				});
			}
			let inst_id = args[0].trim().parse::<usize>().unwrap_or(0);
			let exp_name = unquote_json(&args[1]);
			let fn_args = &args[2..];
			match unsafe { rt.call_export(vmctx, inst_id, &exp_name, fn_args) } {
				Ok(WasmCallResult::Void) => Some(VAL_UNDEF),
				Ok(WasmCallResult::Single(v)) => Some(f64::to_bits(v) as i64),
				Ok(WasmCallResult::MultiJson(json)) => {
					Some(unsafe { alloc_js_str(vmctx, &json) }.unwrap_or(VAL_UNDEF))
				}
				Err((err_name, msg)) => Some(unsafe { raise_wasm_error(vmctx, &err_name, &msg) }),
			}
		}
		"__wasm_global_new" => {
			let vtype = args.first().map(|s| unquote_json(s)).unwrap_or_else(|| "i32".to_owned());
			let mutable = args.get(1).and_then(|s| s.parse::<i32>().ok()).unwrap_or(0) != 0;
			let init = args.get(2).and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
			match rt.global_new(&vtype, mutable, init) {
				Ok(id) => Some(f64::to_bits(id as f64) as i64),
				Err(e) => Some(unsafe { raise_wasm_error(vmctx, "TypeError", &e) }),
			}
		}
		_ => {
			let a0 = args
				.first()
				.map(|s| unsafe { decode_json_to_val(vmctx, s) })
				.unwrap_or(VAL_UNDEF);
			let a1 = args
				.get(1)
				.map(|s| unsafe { decode_json_to_val(vmctx, s) })
				.unwrap_or(VAL_UNDEF);
			unsafe { maybe_handle_wasm_call(vmctx, name, a0, a1) }
		}
	}
}

// ---------------------------------------------------------------------------
// Helpers: ArrayBuffer allocation in js2wasm linear memory & Val conversion
// ---------------------------------------------------------------------------

pub enum WasmCallResult {
	Void,
	Single(f64),
	MultiJson(String),
}

/// O(1) refresh of cached `(data_ptr, byte_len)` views for Wasmtime memories.
/// Detaches any existing JS `ArrayBuffer` header whose `byte_len` changed due to an
/// in-Wasm `memory.grow`.
unsafe fn refresh_ext_mem_views_with_ctx(
	vmctx: *mut VmContext,
	memories: &[Memory],
	ext_mem_views: &mut Vec<(*mut u8, usize)>,
	memory_buffers: &mut HashMap<usize, (usize, usize)>,
	instance_memories: &HashMap<usize, Vec<usize>>,
	inst_id: usize,
	store: impl AsContext,
) {
	if ext_mem_views.len() < memories.len() {
		ext_mem_views.resize(memories.len(), (std::ptr::null_mut(), 0));
	}
	let refresh_one = |mem_id: usize,
	                   ext_mem_views: &mut Vec<(*mut u8, usize)>,
	                   memory_buffers: &mut HashMap<usize, (usize, usize)>| {
		let Some(idx) = mem_id.checked_sub(1) else {
			return;
		};
		let Some(&mem) = memories.get(idx) else {
			return;
		};
		let ptr = mem.data_ptr(&store);
		let new_len = mem.data_size(&store);
		ext_mem_views[idx] = (ptr, new_len);
		if let Some(&(ab_addr, ab_len)) = memory_buffers.get(&mem_id)
			&& ab_len != new_len
		{
			memory_buffers.remove(&mem_id);
			unsafe { detach_js_arraybuf(vmctx, ab_addr) };
		}
	};
	if inst_id != 0
		&& let Some(scoped) = instance_memories.get(&inst_id)
	{
		for &mem_id in scoped {
			refresh_one(mem_id, ext_mem_views, memory_buffers);
		}
		return;
	}
	for mem_id in 1..=memories.len() {
		refresh_one(mem_id, ext_mem_views, memory_buffers);
	}
}

/// Detach an existing external-backed `HEAP_TAG_ARRAYBUF` header in-place by zeroing
/// `byte_len` (+4) and `ext_mem_id` (+12).
unsafe fn detach_js_arraybuf(vmctx: *mut VmContext, ab_addr: usize) {
	if vmctx.is_null() {
		return;
	}
	let host = unsafe { &mut *(*vmctx).host };
	let m = &mut host.mem_backing;
	if ab_addr.checked_add(16).is_none_or(|e| e > m.len()) {
		return;
	}
	let tag = u32::from_le_bytes([m[ab_addr], m[ab_addr + 1], m[ab_addr + 2], m[ab_addr + 3]]);
	if tag != HEAP_TAG_ARRAYBUF {
		return;
	}
	m[ab_addr + 4..ab_addr + 8].copy_from_slice(&0u32.to_le_bytes());
	m[ab_addr + 12..ab_addr + 16].copy_from_slice(&0u32.to_le_bytes());
}

/// Allocate a 16-byte external-backed `HEAP_TAG_ARRAYBUF` header
/// (`[tag=7, byte_len, data_ptr=0, ext_mem_id=mem_id]`) with zero byte-payload allocation.
unsafe fn alloc_ext_js_arraybuf(
	vmctx: *mut VmContext,
	byte_len: usize,
	mem_id: usize,
) -> Option<(i64, usize)> {
	let ab_addr = unsafe { host_bump_block(vmctx, 16, true) }?;
	let host = unsafe { &mut *(*vmctx).host };
	let m = &mut host.mem_backing;
	m[ab_addr..ab_addr + 4].copy_from_slice(&HEAP_TAG_ARRAYBUF.to_le_bytes());
	m[ab_addr + 4..ab_addr + 8].copy_from_slice(&(byte_len as u32).to_le_bytes());
	m[ab_addr + 8..ab_addr + 12].copy_from_slice(&0u32.to_le_bytes());
	m[ab_addr + 12..ab_addr + 16].copy_from_slice(&(mem_id as u32).to_le_bytes());
	let tagged = (((TAG_HI_ARRAYBUF as u64) << 32) | (ab_addr as u64)) as i64;
	Some((tagged, ab_addr))
}

fn quote_json_string(s: &str) -> String {
	let bytes = s.as_bytes();
	let mut out = String::with_capacity(bytes.len() + 2);
	out.push('"');
	let mut start = 0usize;
	let mut i = 0usize;
	while i < bytes.len() {
		let repl = match bytes[i] {
			b'"' => "\\\"",
			b'\\' => "\\\\",
			b'\n' => "\\n",
			b'\r' => "\\r",
			b'\t' => "\\t",
			_ => {
				i += 1;
				continue;
			}
		};
		if i > start {
			out.push_str(&s[start..i]);
		}
		out.push_str(repl);
		i += 1;
		start = i;
	}
	if start < bytes.len() {
		out.push_str(&s[start..]);
	}
	out.push('"');
	out
}

/// Bump-allocate a `HEAP_TAG_ARRAYBUF` header (`[tag=7, byte_len, data_ptr]`) plus
/// backing byte payload in `js2wasm` linear memory.
#[allow(dead_code)]
pub(crate) unsafe fn alloc_js_arraybuf(vmctx: *mut VmContext, bytes: &[u8]) -> Option<(i64, usize)> {
	let data_ptr = unsafe { host_bump_block(vmctx, bytes.len(), true) }?;
	let ab_addr = unsafe { host_bump_block(vmctx, 16, true) }?;
	let host = unsafe { &mut *(*vmctx).host };
	let m = &mut host.mem_backing;
	m[ab_addr..ab_addr + 4].copy_from_slice(&HEAP_TAG_ARRAYBUF.to_le_bytes());
	m[ab_addr + 4..ab_addr + 8].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
	m[ab_addr + 8..ab_addr + 12].copy_from_slice(&(data_ptr as u32).to_le_bytes());
	m[data_ptr..data_ptr + bytes.len()].copy_from_slice(bytes);
	let tagged = (((TAG_HI_ARRAYBUF as u64) << 32) | (ab_addr as u64)) as i64;
	Some((tagged, ab_addr))
}

fn unquote_json(s: &str) -> String {
	let t = s.trim();
	if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
		let inner = &t[1..t.len() - 1];
		let bytes = inner.as_bytes();
		if !bytes.contains(&b'\\') {
			return inner.to_owned();
		}
		let mut out = String::with_capacity(inner.len());
		let mut start = 0usize;
		let mut i = 0usize;
		while i < bytes.len() {
			if bytes[i] == b'\\' && i + 1 < bytes.len() {
				let ch = match bytes[i + 1] {
					b'"' => '"',
					b'\\' => '\\',
					b'n' => '\n',
					b'r' => '\r',
					b't' => '\t',
					_ => {
						i += 1;
						continue;
					}
				};
				if i > start {
					out.push_str(&inner[start..i]);
				}
				out.push(ch);
				i += 2;
				start = i;
				continue;
			}
			i += 1;
		}
		if start < bytes.len() {
			out.push_str(&inner[start..]);
		}
		out
	} else {
		t.to_owned()
	}
}

fn val_type_code(vt: &ValType) -> char {
	match vt {
		ValType::I32 => 'i',
		ValType::I64 => 'j',
		ValType::F32 => 'f',
		ValType::F64 => 'd',
		ValType::Ref(rt) if rt.heap_type().is_extern() => 'e',
		ValType::Ref(rt) if rt.heap_type().is_func() => 'u',
		_ => 'i',
	}
}

fn extern_handle_from_ref(store: impl AsContext, r: &Option<Rooted<ExternRef>>) -> u32 {
	match r {
		None => 0,
		Some(ext) => ext
			.data(store.as_context())
			.ok()
			.flatten()
			.and_then(|any| any.downcast_ref::<u32>().copied())
			.unwrap_or(0),
	}
}

fn make_extern_ref(
	store: impl AsContextMut,
	handle: u32,
) -> Result<Option<Rooted<ExternRef>>, String> {
	if handle == 0 {
		Ok(None)
	} else {
		ExternRef::new(store, handle)
			.map(Some)
			.map_err(|e| format!("{e}"))
	}
}

fn zero_wasm_val(vt: &ValType) -> Val {
	match vt {
		ValType::I32 => Val::I32(0),
		ValType::I64 => Val::I64(0),
		ValType::F32 => Val::F32(0),
		ValType::F64 => Val::F64(0),
		ValType::Ref(rt) if rt.heap_type().is_extern() => Val::ExternRef(None),
		ValType::Ref(rt) if rt.heap_type().is_func() => Val::FuncRef(None),
		ValType::Ref(_) => Val::AnyRef(None),
		_ => Val::I32(0),
	}
}

fn f64_to_wasm_val(v: f64, vt: &ValType) -> Val {
	match vt {
		ValType::I32 => Val::I32(v as i32),
		ValType::I64 => Val::I64(v as i64),
		ValType::F32 => Val::F32((v as f32).to_bits()),
		ValType::F64 => Val::F64(v.to_bits()),
		ValType::Ref(rt) if rt.heap_type().is_extern() => Val::ExternRef(None),
		ValType::Ref(rt) if rt.heap_type().is_func() => Val::FuncRef(None),
		ValType::Ref(_) => Val::AnyRef(None),
		_ => Val::I32(v as i32),
	}
}

fn json_to_wasm_val_in_store(
	store: impl AsContextMut,
	raw: &str,
	vt: &ValType,
) -> Result<Val, String> {
	let trimmed = raw.trim();
	match vt {
		ValType::Ref(rt) if rt.heap_type().is_extern() => {
			let handle = trimmed.parse::<f64>().unwrap_or(0.0) as u32;
			Ok(Val::ExternRef(make_extern_ref(store, handle)?))
		}
		ValType::Ref(rt) if rt.heap_type().is_func() => Ok(Val::FuncRef(None)),
		ValType::Ref(_) => Ok(Val::AnyRef(None)),
		_ => {
			let n = match trimmed {
				"true" => 1.0,
				"false" => 0.0,
				other => other.parse::<f64>().unwrap_or(0.0),
			};
			Ok(f64_to_wasm_val(n, vt))
		}
	}
}

fn wasm_val_to_f64(v: &Val) -> f64 {
	match *v {
		Val::I32(x) => x as f64,
		Val::I64(x) => x as f64,
		Val::F32(bits) => f32::from_bits(bits) as f64,
		Val::F64(bits) => f64::from_bits(bits),
		_ => 0.0,
	}
}

fn push_wasm_val_json(out: &mut String, v: &Val) {
	let n = wasm_val_to_f64(v);
	if n.is_nan() || n.is_infinite() {
		out.push_str("null");
	} else if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
		push_i64(out, n as i64);
	} else {
		let _ = write!(out, "{n}");
	}
}

fn wasm_val_to_json(v: &Val) -> String {
	let mut out = String::with_capacity(24);
	push_wasm_val_json(&mut out, v);
	out
}

#[inline]
fn push_i64(out: &mut String, v: i64) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 21];
	let mut pos = 21usize;
	let neg = v < 0;
	let mut u = if neg { (-(v as i128)) as u64 } else { v as u64 };
	while u > 0 {
		pos -= 1;
		buf[pos] = b'0' + (u % 10) as u8;
		u /= 10;
	}
	if neg {
		pos -= 1;
		buf[pos] = b'-';
	}
	// SAFETY: buf[pos..21] contains only ASCII digits and optional '-'.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..21]) });
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::Js2wasmSession;

	fn bytes_to_js_u8_literal(bytes: &[u8]) -> String {
		let mut out = String::with_capacity(bytes.len() * 4 + 32);
		out.push_str("new Uint8Array([");
		for (i, b) in bytes.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			out.push_str(&b.to_string());
		}
		out.push_str("])");
		out
	}

	/// Hand-crafted valid MVP Wasm module:
	/// (module
	///   (import "env" "host_add" (func $host_add (param i32 i32) (result i32)))
	///   (func (export "run") (param i32 i32) (result i32)
	///     local.get 0
	///     local.get 1
	///     call $host_add
	///     i32.const 2
	///     i32.mul))
	fn wasm_with_host_import() -> Vec<u8> {
		vec![
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
			// Type section (id 1): 1 func type (i32, i32) -> (i32)
			0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
			// Import section (id 2): env.host_add func type 0
			0x02, 0x10, 0x01, 0x03, b'e', b'n', b'v', 0x08, b'h', b'o', b's', b't', b'_', b'a',
			b'd', b'd', 0x00, 0x00,
			// Function section (id 3): 1 func of type 0
			0x03, 0x02, 0x01, 0x00,
			// Export section (id 7): "run" -> func 1
			0x07, 0x07, 0x01, 0x03, b'r', b'u', b'n', 0x00, 0x01,
			// Code section (id 10): 1 body of 11 bytes: local.get 0, local.get 1, call 0, i32.const 2, i32.mul, end
			0x0a, 0x0d, 0x01, 0x0b, 0x00, 0x20, 0x00, 0x20, 0x01, 0x10, 0x00, 0x41, 0x02, 0x6c,
			0x0b,
		]
	}

	/// Hand-crafted valid MVP Wasm module with an infinite loop:
	/// (module
	///   (func (export "spin")
	///     (loop (br 0))))
	fn wasm_infinite_loop() -> Vec<u8> {
		vec![
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
			// Type section: () -> ()
			0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
			// Function section: 1 func of type 0
			0x03, 0x02, 0x01, 0x00,
			// Export section: "spin" -> func 0
			0x07, 0x08, 0x01, 0x04, b's', b'p', b'i', b'n', 0x00, 0x00,
			// Code section: loop (void), br 0, end, end
			0x0a, 0x09, 0x01, 0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b,
		]
	}

	/// Hand-crafted valid MVP Wasm module declaring `(memory 4)` (256 KiB).
	fn wasm_memory_4_pages() -> Vec<u8> {
		vec![
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
			// Memory section (id 5): 1 memory, flags=0 (no max), initial=4 pages
			0x05, 0x03, 0x01, 0x00, 0x04,
			// Export section (id 7): "memory" -> mem 0
			0x07, 0x0a, 0x01, 0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
		]
	}

	#[test]
	fn wasm_guest_instantiate_real_codec_wasm_fixture() {
		let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist/codec.wasm");
		let bytes = std::fs::read(&path).expect("read dist/codec.wasm");
		assert_eq!(bytes.len(), 1449);

		let js = format!(
			r#"
			const bytes = {u8_lit};
			const valid = WebAssembly.validate(bytes);
			const mod = new WebAssembly.Module(bytes);
			const exps = WebAssembly.Module.exports(mod);
			const inst = new WebAssembly.Instance(mod);
			const ip = inst.exports.i();
			const op = inst.exports.o();
			const mem = new Uint8Array(inst.exports.memory.buffer);
			// Write "hello" (104, 101, 108, 108, 111) into codec input buffer
			mem[ip + 0] = 104;
			mem[ip + 1] = 101;
			mem[ip + 2] = 108;
			mem[ip + 3] = 108;
			mem[ip + 4] = 111;
			const elen = inst.exports.e(5);
			const out = String.fromCharCode(
				mem[op + 0], mem[op + 1], mem[op + 2], mem[op + 3],
				mem[op + 4], mem[op + 5], mem[op + 6]
			);
			let asyncOk = false;
			WebAssembly.instantiate(bytes).then(function(res) {{
				asyncOk = res.instance.exports.i() === 4160;
			}});
			console.log(valid + "|" + exps.length + "|" + ip + "|" + op + "|" + elen + "|" + out + "|" + asyncOk);
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "codec_e2e.js").expect("eval codec e2e");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|5|4160|20544|7|aGVsbA4|true"]);
	}

	#[test]
	fn wasm_guest_host_import_function_roundtrip() {
		let bytes = wasm_with_host_import();
		let js = format!(
			r#"
			const bytes = {u8_lit};
			const mod = new WebAssembly.Module(bytes);
			const imps = WebAssembly.Module.imports(mod);
			const inst = new WebAssembly.Instance(mod, {{
				env: {{
					host_add: function(a, b) {{
						return a + b + 100;
					}}
				}}
			}});
			const res = inst.exports.run(10, 11);
			console.log(imps.length + "|" + imps[0].module + "." + imps[0].name + "|" + res);
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "host_import.js").expect("eval host import");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["1|env.host_add|242"]);
	}

	#[test]
	fn wasm_guest_fuel_budget_stops_infinite_loop() {
		let bytes = wasm_infinite_loop();
		let js = format!(
			r#"
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod);
			inst.exports.spin();
			console.log("unreachable-after-spin");
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess.set_wasm_limits(WasmLimits {
			fuel_budget: 50_000,
			..WasmLimits::default()
		})
		.expect("set_wasm_limits");

		let rc = sess.eval(&js, "fuel_limit.js").expect("eval fuel limit");
		assert_ne!(rc, 0, "infinite loop must trap when fuel runs out");
		assert!(sess.take_logs().is_empty());
		let err = sess.take_error().expect("expected OutOfFuel RuntimeError");
		assert_eq!(err.name, "RuntimeError");
		assert!(
			err.message.contains("all fuel consumed"),
			"unexpected error message: {}",
			err.message
		);
		assert_eq!(sess.wasm_remaining_fuel(), 0);
	}

	#[test]
	fn wasm_guest_memory_cap_enforced_per_session() {
		let bytes = wasm_memory_4_pages();
		let js_mem_ctor = r#"
			const m = new WebAssembly.Memory({ initial: 4 });
			console.log("mem-bytes=" + m.buffer.byteLength);
		"#;
		let js_mod_mem = format!(
			r#"
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod);
			console.log("inst-bytes=" + inst.exports.memory.buffer.byteLength);
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		// Session A: tight 2-page (128 KiB) cap -> both 4-page requests must fail.
		let mut sess_a = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess_a
			.set_wasm_limits(WasmLimits {
				max_memory_bytes: 2 * WASM_PAGE_SIZE,
				..WasmLimits::default()
			})
			.expect("set tight memory cap");

		let rc_ctor = sess_a.eval(js_mem_ctor, "mem_cap_ctor.js").expect("eval ctor");
		assert_ne!(rc_ctor, 0, "new WebAssembly.Memory({{initial: 4}}) must fail under 2-page cap");
		let err_ctor = sess_a.take_error().expect("expected RangeError");
		assert_eq!(err_ctor.name, "RangeError");

		let rc_mod = sess_a.eval(&js_mod_mem, "mem_cap_mod.js").expect("eval mod");
		assert_ne!(rc_mod, 0, "instantiating 4-page module must fail under 2-page cap");
		let err_mod = sess_a.take_error().expect("expected RangeError");
		assert_eq!(err_mod.name, "RangeError");

		// Session B (sibling in the same process): default 64 MiB cap -> succeeds!
		let mut sess_b = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc_b = sess_b.eval(&js_mod_mem, "mem_cap_sibling.js").expect("eval sibling");
		assert_eq!(rc_b, 0, "err={:?}", sess_b.take_error());
		assert_eq!(sess_b.take_logs(), vec!["inst-bytes=262144"]);
	}

	#[test]
	fn wasm_guest_epoch_interruption_wired_to_terminate() {
		let bytes = wasm_infinite_loop();
		let setup_js = format!(
			r#"
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod);
			globalThis.spinWasm = inst.exports.spin;
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess.set_wasm_limits(WasmLimits {
			fuel_budget: 10_000_000_000,
			..WasmLimits::default()
		})
		.expect("set high fuel");
		assert_eq!(
			sess.eval(&setup_js, "epoch_setup.js").expect("setup spin"),
			0,
			"err={:?}",
			sess.take_error()
		);

		let handle = sess.terminate_handle();
		let killer = std::thread::spawn(move || {
			std::thread::sleep(std::time::Duration::from_millis(40));
			handle.terminate();
		});
		let err_msg = sess
			.call_global("spinWasm", "[]")
			.expect_err("spinWasm must be interrupted by epoch bump");
		killer.join().unwrap();

		assert!(
			err_msg.contains("TerminationError") && err_msg.contains("epoch"),
			"unexpected error message: {err_msg}"
		);
	}

	#[test]
	fn wasm_guest_export_memory_grow_refreshes_buffer() {
		// Minimal module: (memory (export "memory") 1)
		// (func (export "grow_and_store") (param i32 i32 i32) (result i32)
		//   local.get 0 memory.grow drop
		//   local.get 1 local.get 2 i32.store8
		//   local.get 1)
		// (func (export "load_byte") (param i32) (result i32)
		//   local.get 0 i32.load8_u)
		let bytes: Vec<u8> = vec![
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
			// Type section: 2 types: (i32,i32,i32)->i32 and (i32)->i32
			0x01, 0x0d, 0x02,
			0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
			0x60, 0x01, 0x7f, 0x01, 0x7f,
			// Function section: 2 funcs
			0x03, 0x03, 0x02, 0x00, 0x01,
			// Memory section: 1 memory, initial=1
			0x05, 0x03, 0x01, 0x00, 0x01,
			// Export section: memory, grow_and_store, load_byte
			0x07, 0x27, 0x03,
			0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
			0x0e, b'g', b'r', b'o', b'w', b'_', b'a', b'n', b'd', b'_', b's', b't', b'o', b'r', b'e', 0x00, 0x00,
			0x09, b'l', b'o', b'a', b'd', b'_', b'b', b'y', b't', b'e', 0x00, 0x01,
			// Code section
			0x0a, 0x1a, 0x02,
			// grow_and_store body (16 bytes)
			0x10, 0x00,
			0x20, 0x00, 0x40, 0x00, 0x1a,
			0x20, 0x01, 0x20, 0x02, 0x3a, 0x00, 0x00,
			0x20, 0x01, 0x0b,
			// load_byte body (7 bytes)
			0x07, 0x00,
			0x20, 0x00, 0x2d, 0x00, 0x00, 0x0b,
		];
		let js = format!(
			r#"
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod);
			const before = inst.exports.memory.buffer.byteLength;
			const ptr = inst.exports.grow_and_store(1, 65544, 173);
			const after = inst.exports.memory.buffer.byteLength;
			const view = new Uint8Array(inst.exports.memory.buffer, ptr, 4);
			const readBack = view[0];
			view.set([173, 42, 99, 7]);
			console.log([
				before,
				after,
				ptr,
				readBack,
				inst.exports.load_byte(ptr + 1),
				inst.exports.load_byte(ptr + 2),
				mod instanceof WebAssembly.Module,
				inst instanceof WebAssembly.Instance
			].join("|"));
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "wasm_mem_grow_refresh.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["65536|131072|65544|173|42|99|true|true"]
		);
	}

	#[test]
	fn wasm_guest_externref_table_and_callback_roundtrip() {
		// Hand-crafted wasm-bindgen-style reference-types module:
		// (module
		//   (type $t0 (func (param externref i32) (result externref)))
		//   (type $t1 (func (param externref) (result externref)))
		//   (import "env" "invoke_cb" (func $invoke_cb (type $t0)))
		//   (table (export "__wbindgen_export_0") 4 externref)
		//   (func (export "installLogCallback") (type $t1) (param externref) (result externref)
		//     i32.const 4 local.get 0 table.set 0
		//     i32.const 4 table.get 0 i32.const 42 call 0))
		let bytes: Vec<u8> = vec![
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
			// Type section (id 1): 2 types
			0x01, 0x0c, 0x02,
			0x60, 0x02, 0x6f, 0x7f, 0x01, 0x6f,
			0x60, 0x01, 0x6f, 0x01, 0x6f,
			// Import section (id 2): env.invoke_cb -> func type 0
			0x02, 0x11, 0x01,
			0x03, b'e', b'n', b'v',
			0x09, b'i', b'n', b'v', b'o', b'k', b'e', b'_', b'c', b'b',
			0x00, 0x00,
			// Function section (id 3): 1 func of type 1
			0x03, 0x02, 0x01, 0x01,
			// Table section (id 4): 1 table, externref (0x6f), min=4
			0x04, 0x04, 0x01, 0x6f, 0x00, 0x04,
			// Export section (id 7): __wbindgen_export_0 (table 0), installLogCallback (func 1)
			0x07, 0x2c, 0x02,
			0x13, b'_', b'_', b'w', b'b', b'i', b'n', b'd', b'g', b'e', b'n', b'_', b'e', b'x', b'p', b'o', b'r', b't', b'_', b'0', 0x01, 0x00,
			0x12, b'i', b'n', b's', b't', b'a', b'l', b'l', b'L', b'o', b'g', b'C', b'a', b'l', b'l', b'b', b'a', b'c', b'k', 0x00, 0x01,
			// Code section (id 10): 1 body (16 bytes)
			0x0a, 0x12, 0x01,
			0x10, 0x00,
			0x41, 0x04,
			0x20, 0x00,
			0x26, 0x00,
			0x41, 0x04,
			0x25, 0x00,
			0x41, 0x2a,
			0x10, 0x00,
			0x0b,
		];

		let js = format!(
			r#"
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod, {{
				env: {{
					invoke_cb: function(cb, n) {{
						return {{ msg: cb(n), doubled: n * 2 }};
					}}
				}}
			}});
			const tbl = inst.exports.__wbindgen_export_0;
			const offset = tbl.grow(4);
			tbl.set(offset + 0, undefined);
			tbl.set(offset + 1, null);
			tbl.set(offset + 2, true);
			tbl.set(offset + 3, false);
			const initUndef = tbl.get(offset + 0) === undefined;
			const initNull = tbl.get(offset + 1) === null;
			const initTrue = tbl.get(offset + 2) === true;
			const initFalse = tbl.get(offset + 3) === false;

			const cbFn = function(x) {{
				return "log:" + x;
			}};
			const res = inst.exports.installLogCallback(cbFn);
			const storedCbMatches = tbl.get(4) === cbFn;

			const standalone = new WebAssembly.Table({{ element: "externref", initial: 1 }});
			const prevLen = standalone.grow(2);
			const marker = {{ tag: "ok" }};
			standalone.set(1, marker);

			console.log([
				offset,
				tbl.length,
				initUndef,
				initNull,
				initTrue,
				initFalse,
				storedCbMatches,
				res.msg,
				res.doubled,
				prevLen,
				standalone.length,
				standalone.get(1) === marker
			].join("|"));
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "externref_roundtrip.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["4|8|true|true|true|true|true|log:42|84|1|3|true"]
		);
	}

	#[test]
	fn wasm_guest_host_import_memory_writeback_five_args_multivalue_and_funcref_table() {
		// Hand-crafted wasm-bindgen-style module exercising all 4 Discord fixes:
		// (module
		//   (type $t_write (func (param i32 externref)))              ;; 0: host writes (ptr,len) at retptr
		//   (type $t_five  (func (param i32 i32 i32 i32 i32) (result i32))) ;; 1: 5-arg host import
		//   (type $t_mv    (func (param externref) (result i32 i32 i32)))   ;; 2: multi-value export
		//   (type $t_dtor  (func (param i32 i32) (result i32)))             ;; 3: funcref table entry
		//   (import "env" "write_retptr" (func $write_retptr (type 0)))
		//   (import "env" "sum5"         (func $sum5         (type 1)))
		//   (memory (export "memory") 1)
		//   (table (export "__wbindgen_export_5") 2 funcref)
		//   (elem (i32.const 1) func 3)
		//   (func (export "run_mv") (type 2) (param externref) (result i32 i32 i32)
		//     ;; Write magic byte 0x5A at addr 16 before calling host so host can read it back
		//     i32.const 16 i32.const 90 i32.store8
		//     ;; Call host write_retptr(32, local.get 0) which writes i32(ptr=128) at 32 and i32(len=7) at 36
		//     i32.const 32 local.get 0 call 0
		//     ;; Read back ptr, len written by host into linear memory, plus 5-arg sum5(1,2,3,4,5)
		//     i32.const 32 i32.load
		//     i32.const 36 i32.load
		//     i32.const 1 i32.const 2 i32.const 3 i32.const 4 i32.const 5 call 1)
		//   (func $dtor (type 3) (param i32 i32) (result i32)
		//     local.get 0 local.get 1 i32.add))
		let mut bytes: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		let push_sec = |buf: &mut Vec<u8>, id: u8, payload: &[u8]| {
			buf.push(id);
			buf.push(payload.len() as u8);
			buf.extend_from_slice(payload);
		};
		// Type section (id 1): 4 types
		push_sec(
			&mut bytes,
			1,
			&[
				0x04,
				0x60, 0x02, 0x7f, 0x6f, 0x00,
				0x60, 0x05, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
				0x60, 0x01, 0x6f, 0x03, 0x7f, 0x7f, 0x7f,
				0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
			],
		);
		// Import section (id 2): env.write_retptr (type 0), env.sum5 (type 1)
		push_sec(
			&mut bytes,
			2,
			&[
				0x02,
				0x03, b'e', b'n', b'v', 0x0c, b'w', b'r', b'i', b't', b'e', b'_', b'r', b'e', b't', b'p', b't', b'r', 0x00, 0x00,
				0x03, b'e', b'n', b'v', 0x04, b's', b'u', b'm', b'5', 0x00, 0x01,
			],
		);
		// Function section (id 3): func 2 -> type 2, func 3 -> type 3
		push_sec(&mut bytes, 3, &[0x02, 0x02, 0x03]);
		// Table section (id 4): 1 funcref table, initial=2
		push_sec(&mut bytes, 4, &[0x01, 0x70, 0x00, 0x02]);
		// Memory section (id 5): 1 memory, initial=1
		push_sec(&mut bytes, 5, &[0x01, 0x00, 0x01]);
		// Export section (id 7): memory, __wbindgen_export_5, run_mv
		push_sec(
			&mut bytes,
			7,
			&[
				0x03,
				0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
				0x13, b'_', b'_', b'w', b'b', b'i', b'n', b'd', b'g', b'e', b'n', b'_', b'e', b'x', b'p', b'o', b'r', b't', b'_', b'5', 0x01, 0x00,
				0x06, b'r', b'u', b'n', b'_', b'm', b'v', 0x00, 0x02,
			],
		);
		// Element section (id 9): table 0 offset 1 -> func 3
		push_sec(&mut bytes, 9, &[0x01, 0x00, 0x41, 0x01, 0x0b, 0x01, 0x03]);
		// Code section (id 10): 2 bodies
		let run_mv_body: Vec<u8> = vec![
			0x00, // 0 locals
			0x41, 0x10, 0x41, 0x2a, 0x3a, 0x00, 0x00, // i32.const 16; i32.const 42; i32.store8
			0x41, 0x20, 0x20, 0x00, 0x10, 0x00, // i32.const 32; local.get 0; call 0
			0x41, 0x20, 0x28, 0x02, 0x00, // i32.const 32; i32.load
			0x41, 0x24, 0x28, 0x02, 0x00, // i32.const 36; i32.load
			0x41, 0x01, 0x41, 0x02, 0x41, 0x03, 0x41, 0x04, 0x41, 0x05, 0x10, 0x01, // sum5(1..5)
			0x0b,
		];
		let dtor_body: Vec<u8> = vec![0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b];
		let mut code_sec = vec![0x02];
		code_sec.push(run_mv_body.len() as u8);
		code_sec.extend_from_slice(&run_mv_body);
		code_sec.push(dtor_body.len() as u8);
		code_sec.extend_from_slice(&dtor_body);
		push_sec(&mut bytes, 10, &code_sec);

		let js = format!(
			r#"
			let instRef = null;
			let sawByte16 = -1;
			const mod = new WebAssembly.Module({u8_lit});
			const inst = new WebAssembly.Instance(mod, {{
				env: {{
					write_retptr: function(retptr, strVal) {{
						const u8 = new Uint8Array(instRef.exports.memory.buffer);
						sawByte16 = u8[16];
						const dv = new DataView(instRef.exports.memory.buffer);
						dv.setInt32(retptr + 0, 128, true);
						dv.setInt32(retptr + 4, strVal.length, true);
					}},
					sum5: function(a, b, c, d, e) {{
						return a + b + c + d + e;
					}}
				}}
			}});
			instRef = inst;
			const mv = inst.exports.run_mv("discord");
			const nullSlot = inst.exports.__wbindgen_export_5.get(0);
			const dtorFn = inst.exports.__wbindgen_export_5.get(1);
			const dtorRes = dtorFn(100, 23);
			console.log([
				sawByte16,
				Array.isArray(mv),
				mv[0],
				mv[1],
				mv[2],
				nullSlot === null,
				typeof dtorFn,
				dtorRes
			].join("|"));
			"#,
			u8_lit = bytes_to_js_u8_literal(&bytes)
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(&js, "wasm_host_mem_mv_funcref.js")
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["42|true|128|7|15|true|function|123"]
		);
	}

	#[test]
	fn wasm_compile_cache_hit_same_session_and_cross_session() {
		let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist/codec.wasm");
		let bytes = std::fs::read(&path).expect("read dist/codec.wasm");

		let mut rt_a = WasmRuntime::new(WasmLimits::default()).expect("rt_a");
		let id1 = rt_a.compile(&bytes).expect("first compile");
		let id2 = rt_a
			.compile(&bytes)
			.expect("second compile (session cache hit)");
		assert_eq!(id1, 1);
		assert_eq!(id2, 2);

		let mut rt_b = WasmRuntime::new(WasmLimits::default()).expect("rt_b");
		let id_b = rt_b
			.compile(&bytes)
			.expect("cross-session compile (cwasm cache hit)");
		assert_eq!(id_b, 1);

		// Confirm exports match and per-session Engine isolation holds.
		assert_eq!(
			rt_a.module_exports_tsv(id1).unwrap(),
			rt_b.module_exports_tsv(id_b).unwrap()
		);
		let inst_b = rt_b.instantiate(id_b, "[]").expect("instantiate in rt_b");
		rt_a.increment_epoch();
		let res_b = unsafe { rt_b.call_export(std::ptr::null_mut(), inst_b, "i", &[]) };
		assert!(
			res_b.is_ok(),
			"bumping rt_a epoch must not interrupt rt_b: {:?}",
			res_b.err()
		);
	}

	#[test]
	fn wasm_bounded_lru_evicts_by_entries_and_bytes() {
		let k1 = WasmCacheKey::from_bytes(b"mod-1");
		let k2 = WasmCacheKey::from_bytes(b"mod-2");
		let k3 = WasmCacheKey::from_bytes(b"mod-3");
		let k_big = WasmCacheKey::from_bytes(b"mod-big");

		let mut lru: BoundedLru<&'static str> = BoundedLru::new(2, 100);
		lru.insert(k1, "one", 40);
		lru.insert(k2, "two", 40);
		// Touch k1 so k2 becomes least-recently-used.
		assert_eq!(lru.get(&k1), Some("one"));
		// Inserting k3 (40 B) exceeds both entry count (2) and byte cap (100) -> evicts k2.
		lru.insert(k3, "three", 40);
		assert_eq!(lru.get(&k2), None);
		assert_eq!(lru.get(&k1), Some("one"));
		assert_eq!(lru.get(&k3), Some("three"));
		assert_eq!(lru.total_bytes, 80);

		// Oversized entry is skipped without evicting live entries.
		lru.insert(k_big, "huge", 101);
		assert_eq!(lru.get(&k_big), None);
		assert_eq!(lru.get(&k1), Some("one"));
		assert_eq!(lru.get(&k3), Some("three"));
	}

	#[test]
	fn wasm_sync_scoped_to_calling_instance_for_imports_and_table_calls() {
		let push_sec = |buf: &mut Vec<u8>, id: u8, payload: &[u8]| {
			buf.push(id);
			buf.push(payload.len() as u8);
			buf.extend_from_slice(payload);
		};

		// Module A:
		// (module
		//   (type (func))                          ;; 0: host import ping()
		//   (type (func (param i32) (result i32))) ;; 1: store arg to memA[0], call ping(), load memA[1]
		//   (import "env" "ping" (func (type 0)))
		//   (table (export "tbl") 1 funcref)
		//   (memory (export "memory") 1)
		//   (elem (i32.const 0) func 1)
		//   (func (export "run") (type 1) (param i32) (result i32)
		//     i32.const 0 local.get 0 i32.store8
		//     call 0
		//     i32.const 1 i32.load8_u))
		let mut mod_a: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		push_sec(&mut mod_a, 1, &[0x02, 0x60, 0x00, 0x00, 0x60, 0x01, 0x7f, 0x01, 0x7f]);
		push_sec(&mut mod_a, 2, &[0x01, 0x03, b'e', b'n', b'v', 0x04, b'p', b'i', b'n', b'g', 0x00, 0x00]);
		push_sec(&mut mod_a, 3, &[0x01, 0x01]);
		push_sec(&mut mod_a, 4, &[0x01, 0x70, 0x00, 0x01]);
		push_sec(&mut mod_a, 5, &[0x01, 0x00, 0x01]);
		push_sec(
			&mut mod_a,
			7,
			&[
				0x03,
				0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
				0x03, b't', b'b', b'l', 0x01, 0x00,
				0x03, b'r', b'u', b'n', 0x00, 0x01,
			],
		);
		push_sec(&mut mod_a, 9, &[0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x01]);
		let run_body: Vec<u8> = vec![
			0x00,
			0x41, 0x00, 0x20, 0x00, 0x3a, 0x00, 0x00, // mem[0] = param0
			0x10, 0x00, // call env.ping
			0x41, 0x01, 0x2d, 0x00, 0x00, // return mem[1]
			0x0b,
		];
		let mut code_a = vec![0x01, run_body.len() as u8];
		code_a.extend_from_slice(&run_body);
		push_sec(&mut mod_a, 10, &code_a);

		// Module B:
		// (module
		//   (type (func (param i32)))
		//   (memory (export "memory") 1)
		//   (func (export "store0") (type 0) (param i32)
		//     i32.const 0 local.get 0 i32.store8))
		let mut mod_b: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		push_sec(&mut mod_b, 1, &[0x01, 0x60, 0x01, 0x7f, 0x00]);
		push_sec(&mut mod_b, 3, &[0x01, 0x00]);
		push_sec(&mut mod_b, 5, &[0x01, 0x00, 0x01]);
		push_sec(
			&mut mod_b,
			7,
			&[
				0x02,
				0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
				0x06, b's', b't', b'o', b'r', b'e', b'0', 0x00, 0x00,
			],
		);
		let store0_body: Vec<u8> = vec![0x00, 0x41, 0x00, 0x20, 0x00, 0x3a, 0x00, 0x00, 0x0b];
		let mut code_b = vec![0x01, store0_body.len() as u8];
		code_b.extend_from_slice(&store0_body);
		push_sec(&mut mod_b, 10, &code_b);

		let js = format!(
			r#"
			let memA = null;
			let memB = null;
			const observed = [];
			const instB = new WebAssembly.Instance(new WebAssembly.Module({mod_b_lit}));
			memB = new Uint8Array(instB.exports.memory.buffer);
			// Write 0x11 into Wasm memory B, then diverge JS shadow B to 0x22.
			instB.exports.store0(0x11);
			memB[0] = 0x22;

			const instA = new WebAssembly.Instance(new WebAssembly.Module({mod_a_lit}), {{
				env: {{
					ping: function() {{
						observed.push(memA[0] + ":" + memB[0]);
						memA[1] = memA[0] + 1;
					}}
				}}
			}});
			memA = new Uint8Array(instA.exports.memory.buffer);

			const r1 = instA.exports.run(0x33);
			const tblFn = instA.exports.tbl.get(0);
			const r2 = tblFn(0x55);
			console.log([r1, r2, memB[0], observed.join(",")].join("|"));
			"#,
			mod_a_lit = bytes_to_js_u8_literal(&mod_a),
			mod_b_lit = bytes_to_js_u8_literal(&mod_b),
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "wasm_sync_scoped.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["52|86|34|51:34,85:34"],
			"instance A host import and table call must sync A without clobbering B"
		);

		// With zero-copy external-backed ArrayBuffers, JS writes to memB[0] = 0x22
		// land directly in Wasmtime linear memory B without waiting for an instB sync.
		let rt = sess.wasm_runtime_mut();
		assert_eq!(rt.memories[0].data(&rt.store)[0], 0x22);
		assert_eq!(rt.memories[1].data(&rt.store)[0], 0x55);
		assert_eq!(rt.memories[1].data(&rt.store)[1], 0x56);
	}

	#[test]
	fn wasm_host_import_throw_unwinds_inside_outer_try_catch() {
		let push_sec = |buf: &mut Vec<u8>, id: u8, payload: &[u8]| {
			buf.push(id);
			buf.push(payload.len() as u8);
			buf.extend_from_slice(payload);
		};

		// (module
		//   (type (func))                   ;; 0: () -> ()
		//   (type (func (result i32)))      ;; 1: () -> i32
		//   (import "env" "boom" (func (type 0)))
		//   (import "env" "safe" (func (type 1)))
		//   (table (export "tbl") 1 funcref)
		//   (elem (i32.const 0) func 2)
		//   (func (export "run") (type 0)   ;; func 2: call boom, then infinite loop if it did not unwind
		//     call 0
		//     (loop br 0))
		//   (func (export "safe") (type 1)  ;; func 3: call safe + 10
		//     call 1
		//     i32.const 10
		//     i32.add))
		let mut wasm: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		push_sec(&mut wasm, 1, &[0x02, 0x60, 0x00, 0x00, 0x60, 0x00, 0x01, 0x7f]);
		push_sec(
			&mut wasm,
			2,
			&[
				0x02,
				0x03, b'e', b'n', b'v', 0x04, b'b', b'o', b'o', b'm', 0x00, 0x00,
				0x03, b'e', b'n', b'v', 0x04, b's', b'a', b'f', b'e', 0x00, 0x01,
			],
		);
		push_sec(&mut wasm, 3, &[0x02, 0x00, 0x01]);
		push_sec(&mut wasm, 4, &[0x01, 0x70, 0x00, 0x01]);
		push_sec(
			&mut wasm,
			7,
			&[
				0x03,
				0x03, b'r', b'u', b'n', 0x00, 0x02,
				0x04, b's', b'a', b'f', b'e', 0x00, 0x03,
				0x03, b't', b'b', b'l', 0x01, 0x00,
			],
		);
		push_sec(&mut wasm, 9, &[0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x02]);
		let run_body: Vec<u8> = vec![0x00, 0x10, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b];
		let safe_body: Vec<u8> = vec![0x00, 0x10, 0x01, 0x41, 0x0a, 0x6a, 0x0b];
		let mut code = vec![0x02, run_body.len() as u8];
		code.extend_from_slice(&run_body);
		code.push(safe_body.len() as u8);
		code.extend_from_slice(&safe_body);
		push_sec(&mut wasm, 10, &code);

		let js = format!(
			r#"
			const sentinel = new Error("kaboom");
			sentinel.name = "BindingError";
			let innerCaught = "";
			const inst = new WebAssembly.Instance(new WebAssembly.Module({wasm_lit}), {{
				env: {{
					boom: function() {{
						throw sentinel;
					}},
					safe: function() {{
						try {{
							throw new Error("inner");
						}} catch (e) {{
							innerCaught = e.message;
							return 32;
						}}
					}}
				}}
			}});

			let caughtExport = null;
			try {{
				inst.exports.run();
			}} catch (e) {{
				caughtExport = e;
			}}

			let caughtTable = null;
			try {{
				const tblFn = inst.exports.tbl.get(0);
				tblFn();
			}} catch (e) {{
				caughtTable = e;
			}}

			let safeRes = -1;
			try {{
				safeRes = inst.exports.safe();
			}} catch (e) {{
				safeRes = -2;
			}}

			console.log([
				caughtExport === sentinel,
				caughtExport && caughtExport.name,
				caughtExport && caughtExport.message,
				caughtTable === sentinel,
				innerCaught,
				safeRes
			].join("|"));
			"#,
			wasm_lit = bytes_to_js_u8_literal(&wasm),
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "wasm_host_throw.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|BindingError|kaboom|true|inner|42"],
			"uncaught host-import throw must unwind Wasm immediately and preserve the original exception, while inner try/catch still works"
		);
	}

	#[test]
	fn wasm_ext_ab_zerocopy_read_write_slice_dataview_grow_detach() {
		fn push_sec(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
			out.push(id);
			out.push(payload.len() as u8);
			out.extend_from_slice(payload);
		}
		// Build a minimal Wasm module with:
		//   (memory (export "memory") 1 4)
		//   (func (export "read_i32") (param i32) (result i32) (i32.load (local.get 0)))
		//   (func (export "write_i32") (param i32 i32) (i32.store (local.get 0) (local.get 1)))
		//   (func (export "grow_in_wasm") (param i32) (result i32) (memory.grow (local.get 0)))
		let mut wasm: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		// Type section: 0: (i32)->(i32), 1: (i32,i32)->()
		push_sec(
			&mut wasm,
			1,
			&[0x02, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x00],
		);
		// Function section: 3 functions -> types [0, 1, 0]
		push_sec(&mut wasm, 3, &[0x03, 0x00, 0x01, 0x00]);
		// Memory section: 1 memory, min 1, max 4
		push_sec(&mut wasm, 5, &[0x01, 0x01, 0x01, 0x04]);
		// Export section: memory, read_i32, write_i32, grow_in_wasm
		push_sec(
			&mut wasm,
			7,
			&[
				0x04,
				0x06, b'm', b'e', b'm', b'o', b'r', b'y', 0x02, 0x00,
				0x08, b'r', b'e', b'a', b'd', b'_', b'i', b'3', b'2', 0x00, 0x00,
				0x09, b'w', b'r', b'i', b't', b'e', b'_', b'i', b'3', b'2', 0x00, 0x01,
				0x0c, b'g', b'r', b'o', b'w', b'_', b'i', b'n', b'_', b'w', b'a', b's', b'm', 0x00, 0x02,
			],
		);
		// Code section
		// read_i32: local.get 0, i32.load align=2 offset=0, end
		let body_read: Vec<u8> = vec![0x00, 0x20, 0x00, 0x28, 0x02, 0x00, 0x0b];
		// write_i32: local.get 0, local.get 1, i32.store align=2 offset=0, end
		let body_write: Vec<u8> = vec![0x00, 0x20, 0x00, 0x20, 0x01, 0x36, 0x02, 0x00, 0x0b];
		// grow_in_wasm: local.get 0, memory.grow 0, end
		let body_grow: Vec<u8> = vec![0x00, 0x20, 0x00, 0x40, 0x00, 0x0b];
		let mut code = vec![0x03];
		for b in [&body_read, &body_write, &body_grow] {
			code.push(b.len() as u8);
			code.extend_from_slice(b);
		}
		push_sec(&mut wasm, 10, &code);

		let js = format!(
			r#"
			const inst = new WebAssembly.Instance(new WebAssembly.Module({wasm_lit}), {{}});
			const mem = inst.exports.memory;
			const ab0 = mem.buffer;
			const u8 = new Uint8Array(ab0);
			const i32 = new Int32Array(ab0);
			const f32 = new Float32Array(ab0);
			const f64 = new Float64Array(ab0);
			const u8c = new Uint8ClampedArray(ab0);
			const dv = new DataView(ab0);

			// 1. JS write -> Wasm read (zero-copy)
			i32[0] = 0x12345678;
			const wasmRead1 = inst.exports.read_i32(0);

			// 2. Wasm write -> JS read (zero-copy)
			inst.exports.write_i32(4, 0x0badf00d);
			const jsReadI32 = i32[1];

			// 3. Float32 / Float64 / Uint8Clamped / fill / copyWithin
			f32[4] = 1.5;
			f64[3] = 3.25;
			u8c[32] = 300;
			u8c[33] = 2.5;
			u8c[34] = 3.5;
			const f32Read = f32[4];
			const f64Read = f64[3];
			const u8cOk = u8c[32] === 255 && u8c[33] === 2 && u8c[34] === 4;
			const fillView = new Uint8Array(ab0, 40, 4);
			fillView.fill(0xab);

			// 4. DataView big-endian and little-endian unaligned read/write
			dv.setUint32(49, 0xdeadbeef, false);
			const dvBe = dv.getUint32(49, false);
			const dvLe = dv.getUint32(49, true);
			dv.setFloat64(57, -12.5, false);
			const dvF64 = dv.getFloat64(57, false);

			// 5. ArrayBuffer.prototype.slice & TypedArray.prototype.slice (ext_ab_copy_to_js)
			const abSlice = new Uint8Array(ab0.slice(40, 44));
			const taSlice = u8.slice(0, 4);

			// 6. JS memory.grow detaches old buffer and preserves bytes in new buffer
			const prev1 = mem.grow(1);
			const detachedLen1 = ab0.byteLength;
			const detachedRead = u8[0];
			u8[0] = 0xff; // must be a no-op on detached buffer
			const ab1 = mem.buffer;
			const i32AfterGrow1 = new Int32Array(ab1);
			const preservedAfterJsGrow = i32AfterGrow1[0];
			i32AfterGrow1[16384] = 777; // write into newly grown page 1
			const wasmReadPage1 = inst.exports.read_i32(65536);

			// 7. In-Wasm memory.grow detaches ab1 and exposes page 2
			const prev2 = inst.exports.grow_in_wasm(1);
			const detachedLen2 = ab1.byteLength;
			const ab2 = mem.buffer;
			const i32AfterGrow2 = new Int32Array(ab2);
			const preservedPage1 = i32AfterGrow2[16384];

			console.log([
				wasmRead1 === 0x12345678,
				jsReadI32 === 0x0badf00d,
				f32Read === 1.5,
				f64Read === 3.25,
				u8cOk,
				abSlice.length === 4 && abSlice[0] === 0xab && abSlice[3] === 0xab,
				taSlice.length === 4 && taSlice[0] === 0x78 && taSlice[3] === 0x12,
				dvBe === 0xdeadbeef && dvLe === 0xefbeadde && dvF64 === -12.5,
				prev1 === 1 && detachedLen1 === 0 && detachedRead === undefined,
				preservedAfterJsGrow === 0x12345678 && wasmReadPage1 === 777,
				prev2 === 2 && detachedLen2 === 0 && ab2.byteLength === 196608 && preservedPage1 === 777
			].join("|"));
			"#,
			wasm_lit = bytes_to_js_u8_literal(&wasm),
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "wasm_ext_ab_zerocopy.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|true|true|true|true|true|true|true|true|true"]
		);
	}

	#[test]
	fn wasm_export_and_table_fn_length_and_arity_above_ten() {
		fn push_sec(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
			out.push(id);
			out.push(payload.len() as u8);
			out.extend_from_slice(payload);
		}
		// Module with 0-, 1-, 2-, 5-, and 12-arg functions exported directly and via a funcref table.
		let mut wasm: Vec<u8> = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
		push_sec(
			&mut wasm,
			1,
			&[
				0x05,
				// type 0: () -> i32
				0x60, 0x00, 0x01, 0x7f,
				// type 1: (i32) -> i32
				0x60, 0x01, 0x7f, 0x01, 0x7f,
				// type 2: (i32, i32) -> i32
				0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
				// type 3: (i32 x 5) -> i32
				0x60, 0x05, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
				// type 4: (i32 x 12) -> i32
				0x60, 0x0c, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f,
				0x01, 0x7f,
			],
		);
		push_sec(&mut wasm, 3, &[0x05, 0x00, 0x01, 0x02, 0x03, 0x04]);
		push_sec(&mut wasm, 4, &[0x01, 0x70, 0x00, 0x03]);
		push_sec(
			&mut wasm,
			7,
			&[
				0x06,
				0x02, b'f', b'0', 0x00, 0x00,
				0x02, b'f', b'1', 0x00, 0x01,
				0x02, b'f', b'2', 0x00, 0x02,
				0x02, b'f', b'5', 0x00, 0x03,
				0x03, b'f', b'1', b'2', 0x00, 0x04,
				0x03, b't', b'b', b'l', 0x01, 0x00,
			],
		);
		// Table slots: 0 -> f0, 1 -> f2, 2 -> f12
		push_sec(&mut wasm, 9, &[0x01, 0x00, 0x41, 0x00, 0x0b, 0x03, 0x00, 0x02, 0x04]);

		let body0: Vec<u8> = vec![0x00, 0x41, 0x07, 0x0b];
		let body1: Vec<u8> = vec![0x00, 0x20, 0x00, 0x0b];
		let body2: Vec<u8> = vec![0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b];
		let body5: Vec<u8> = vec![
			0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x20, 0x02, 0x6a, 0x20, 0x03, 0x6a, 0x20, 0x04,
			0x6a, 0x0b,
		];
		let mut body12: Vec<u8> = vec![0x00, 0x20, 0x00];
		for i in 1u8..12 {
			body12.extend_from_slice(&[0x20, i, 0x6a]);
		}
		body12.push(0x0b);
		let mut code = vec![0x05];
		for b in [&body0, &body1, &body2, &body5, &body12] {
			code.push(b.len() as u8);
			code.extend_from_slice(b);
		}
		push_sec(&mut wasm, 10, &code);

		let js = format!(
			r#"
			const inst = new WebAssembly.Instance(new WebAssembly.Module({wasm_lit}), {{}});
			const ex = inst.exports;
			const t0 = ex.tbl.get(0);
			const t2 = ex.tbl.get(1);
			const t12 = ex.tbl.get(2);
			console.log([
				ex.f0.length,
				ex.f1.length,
				ex.f2.length,
				ex.f5.length,
				ex.f12.length,
				ex.f2.name,
				ex.f2(10, 32),
				ex.f12(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12),
				t0.length,
				t2.length,
				t12.length,
				t2(20, 22),
				t12(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
			].join("|"));
			"#,
			wasm_lit = bytes_to_js_u8_literal(&wasm),
		);

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess.eval(&js, "wasm_fn_length.js").expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["0|1|2|5|12|f2|42|78|0|2|12|42|78"]
		);
	}
}
