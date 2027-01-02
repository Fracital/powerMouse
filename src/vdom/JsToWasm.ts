/**
 * Rust/OXC-powered JS-to-WASM AOT Transpiler + Linear-Memory Heap Snapshot &
 * Instant Restore Engine (`src/vdom/JsToWasm.ts`).
 *
 * Compiles JavaScript directly via the Rust + OXC `js2wasm.wasm` compiler
 * (`rust/js2wasm/`) into a valid MVP WebAssembly binary (`\0asm\x01\0\0\0`):
 *
 * - 64-bit NaN-boxed tagged values inside WASM `i64`:
 *   - Numbers (`f64` bit patterns)
 *   - `undefined`, `null`, `boolean`, `string` (heap ptr), `object` (heap ptr),
 *     `array` (heap ptr), `closure` (heap ptr), `dom` (`domNodeId`)
 * - Bump-allocated linear memory layout:
 *   - `0..1023`: Runtime header (`heapPtr`, `globalEnvPtr`, `listenerCount`,
 *     `stringInternPtr`, `shadowStackDepth`) + shadow call-stack (`128..511`)
 *     + scratch formatting buffer (`512..640`)
 *   - `1024..initialHeapTop`: Pre-baked interned static `STR` literals
 *   - `initialHeapTop..heapPtr`: Bump-allocated `STR`, `ENV`, `CLOSURE`, `OBJ`,
 *     and `ARR` heap objects (all 8-byte aligned)
 * - 1:1 JS debugging parity:
 *   - Compact debug metadata (`WasmDebugInfo`) + linear-memory shadow stack
 *     producing exact V8-style JS stack traces (`formatWasmStackTrace`).
 *   - Exact `Function.prototype.toString()` parity via `getWasmClosureHandle`.
 * - Hyper-optimized direct VDOM & global host bridging (`vdom_create_el`,
 *   `vdom_append_child`, `vdom_set_attr`, `vdom_set_text`, `vdom_get_by_id`,
 *   `vdom_add_listener`, `global_get`, `global_set`, `global_call`).
 * - Snapshot is a single flat `memcpy` of `memory.buffer[0..heapTop]` plus
 *   registered `(nodeId, eventType, closurePtr)` records and debug metadata.
 * - Restore reuses a compiled `WebAssembly.Module` cache, copies `heapBytes`
 *   straight into client linear memory, restores `heapTop`, and re-binds DOM
 *   listeners to `__vdom_invoke` without re-running `__vdom_main()`.
 */

import { fnv1a64UrlHash } from '../edgeBundleHash';
import { SSR_NODE_ID_ATTR } from './HeapSuspend';
import { compileJsWithRust, initJs2Wasm } from './js2wasmLoader';
import {
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualNode,
} from './VirtualDOM';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface WasmListenerRecord {
	nodeId: number;
	eventType: string;
	closurePtr: number;
}

export interface WasmDebugFunctionInfo {
	fnTableIdx: number;
	name: string;
	line: number;
	col: number;
	source: string;
}

export interface WasmDebugLocation {
	fnTableIdx: number;
	line: number;
	col: number;
}

export interface WasmDebugInfo {
	scriptUrl: string;
	functions: WasmDebugFunctionInfo[];
	locations: WasmDebugLocation[];
}

export interface WasmShadowStackFrame {
	fnTableIdx: number;
	locIdx: number;
}

export interface CompileJsToWasmOptions {
	scriptUrl?: string;
}

export interface CompiledWasmModule {
	wasmBinary: Uint8Array;
	wasmHash: bigint;
	functionCount: number;
	staticStringCount: number;
	initialHeapTop: number;
	compileMs: number;
	debugInfo: WasmDebugInfo;
}

export interface WasmClosureHandle {
	(...args: number[]): number;
	readonly closurePtr: number;
	readonly fnTableIdx: number;
	toString(): string;
}

export interface WasmDomHost {
	readonly document: VirtualDocument;
	readonly listeners: WasmListenerRecord[];
	readonly logs: string[];
	readonly globals: Record<string, unknown>;
	bindInstance(instance: WebAssembly.Instance, debugInfo?: WasmDebugInfo): void;
	bindListenerRecord(record: WasmListenerRecord): void;
	createImports(): WebAssembly.Imports;
}

export interface WasmRuntimeExports {
	memory: WebAssembly.Memory;
	__vdom_main: () => void;
	__vdom_invoke: (closurePtr: number, arg?: number) => number;
	__vdom_invoke_val: (closurePtr: number, arg: bigint) => bigint;
	__vdom_get_heap_top: () => number;
	__vdom_set_heap_top: (ptr: number) => void;
	__vdom_alloc_str: (byteLen: number) => number;
	__promise_drain?: () => void;
}

export interface WasmRuntimeInstance {
	readonly instance: WebAssembly.Instance;
	readonly exports: WasmRuntimeExports;
	readonly memory: WebAssembly.Memory;
	readonly wasmBinary: Uint8Array;
	readonly wasmHash: bigint;
	readonly listeners: WasmListenerRecord[];
	readonly domHost: WasmDomHost;
	readonly logs: string[];
	readonly debugInfo?: WasmDebugInfo;
	invoke(closurePtr: number, arg?: number): number;
	getHeapTop(): number;
	getWasmClosureHandle(closurePtr: number): WasmClosureHandle;
}

export interface WasmHeapSnapshot {
	version: 1;
	wasmBinary: Uint8Array;
	wasmHash: bigint;
	heapTop: number;
	heapBytes: Uint8Array;
	listeners: WasmListenerRecord[];
	debugInfo?: WasmDebugInfo;
}

export interface VirtualDomWasmHostOptions {
	onLog?: (message: string) => void;
	globals?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Tagged Value & Memory Layout Constants
// ---------------------------------------------------------------------------

const TAG_HI_UNDEF = 0xfff80001;
const TAG_HI_NULL = 0xfff80002;
const TAG_HI_BOOL = 0xfff80003;
const TAG_HI_STR = 0xfff80004;
const TAG_HI_OBJ = 0xfff80005;
const TAG_HI_ARR = 0xfff80006;
const TAG_HI_CLOSURE = 0xfff80007;
const TAG_HI_DOM = 0xfff80008;

const VAL_UNDEF = 0xfff8000100000000n;
const VAL_NULL = 0xfff8000200000000n;
const VAL_FALSE = 0xfff8000300000000n;
const VAL_TRUE = 0xfff8000300000001n;

const HDR_STACK_DEPTH = 16;
const SHADOW_STACK_BASE = 128; // 48 frames * 8 bytes = 384 bytes (128..511)
const SHADOW_STACK_MAX = 48;

const textEncoder = new TextEncoder();

function writeStringToBuf(
	text: string,
	memory: WebAssembly.Memory | undefined,
	outBufPtr: number,
	maxLen: number,
): number {
	const len = text.length;
	if (len <= 128) {
		let ascii = true;
		for (let i = 0; i < len; i++) {
			if (text.charCodeAt(i) >= 0x80) {
				ascii = false;
				break;
			}
		}
		if (ascii) {
			if (outBufPtr === 0 || !memory) return len;
			const n = Math.min(len, maxLen);
			const mem = cachedMemoryU8(memory);
			for (let i = 0; i < n; i++) mem[outBufPtr + i] = text.charCodeAt(i);
			return n;
		}
	}
	const utf8 = textEncoder.encode(text);
	if (outBufPtr === 0 || !memory) return utf8.byteLength;
	const n = Math.min(utf8.byteLength, maxLen);
	cachedMemoryU8(memory).set(utf8.subarray(0, n), outBufPtr);
	return n;
}
const textDecoder = new TextDecoder();

const f64ScratchBuf = new ArrayBuffer(8);
const f64ScratchView = new DataView(f64ScratchBuf);

function fnv1a64Bytes(bytes: Uint8Array): bigint {
	// 0xcbf29ce484222325 in little-endian 16-bit limbs; multiply by 0x100000001b3 mod 2^64 without per-byte BigInts.
	let h0 = 0x2325;
	let h1 = 0x8422;
	let h2 = 0x9ce4;
	let h3 = 0xcbf2;
	for (let i = 0; i < bytes.length; i++) {
		h0 ^= bytes[i];
		const t0 = h0 * 0x01b3;
		const t1 = h1 * 0x01b3 + (t0 >>> 16);
		const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
		const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
		h0 = t0 & 0xffff;
		h1 = t1 & 0xffff;
		h2 = t2 & 0xffff;
		h3 = t3 & 0xffff;
	}
	const lo = ((h1 << 16) | h0) >>> 0;
	const hi = ((h3 << 16) | h2) >>> 0;
	return (BigInt(hi) << 32n) | BigInt(lo);
}

// ---------------------------------------------------------------------------
// Stack Trace Formatter (Exact V8-style JS Stack Traces)
// ---------------------------------------------------------------------------

/**
 * Format a shadow call-stack captured from WASM linear memory into an exact
 * V8-style JavaScript stack trace (`Error: msg\n    at fn (url:line:col)`).
 */
export function formatWasmStackTrace(
	errorName: string,
	message: string,
	frames: ReadonlyArray<WasmShadowStackFrame>,
	debugInfo?: WasmDebugInfo,
): string {
	const header = message ? `${errorName}: ${message}` : errorName;
	if (!debugInfo || frames.length === 0) return header;

	const lines: string[] = [header];
	const scriptUrl = debugInfo.scriptUrl || '<anonymous>';
	for (let i = frames.length - 1; i >= 0; i--) {
		const frame = frames[i];
		const fnInfo = debugInfo.functions[frame.fnTableIdx];
		const loc = debugInfo.locations[frame.locIdx];
		const line = loc?.line ?? fnInfo?.line ?? 1;
		const col = loc?.col ?? fnInfo?.col ?? 1;
		const fnName = fnInfo?.name || '<anonymous>';
		if (fnName === '<anonymous>') {
			lines.push(`    at ${scriptUrl}:${line}:${col}`);
		} else {
			lines.push(`    at ${fnName} (${scriptUrl}:${line}:${col})`);
		}
	}
	return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Compiled WebAssembly.Module Cache
// ---------------------------------------------------------------------------

const MAX_MODULE_CACHE = 64;
const MODULE_CACHE_EVICT_BATCH = Math.max(1, MAX_MODULE_CACHE >> 3);
const compiledModuleCache = new Map<bigint, WebAssembly.Module>();

const MAX_SOURCE_COMPILE_CACHE = 64;
const MAX_SOURCE_COMPILE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_KEY_LENGTH = 256 * 1024;
const sourceCompileCache = new Map<string, CompiledWasmModule>();
let sourceCompileCacheBytes = 0;

export function clearCompiledWasmModuleCache(): void {
	compiledModuleCache.clear();
	sourceCompileCache.clear();
	sourceCompileCacheBytes = 0;
}

const memDataViewCache = new WeakMap<ArrayBuffer, DataView>();

function getMemoryDataView(memory: WebAssembly.Memory): DataView {
	const buf = memory.buffer;
	let dv = memDataViewCache.get(buf);
	if (!dv) {
		dv = new DataView(buf);
		memDataViewCache.set(buf, dv);
	}
	return dv;
}

function getOrCompileModule(
	wasmBinary: Uint8Array,
	wasmHash?: bigint,
): WebAssembly.Module {
	const key = wasmHash ?? fnv1a64Bytes(wasmBinary);
	const cached = compiledModuleCache.get(key);
	if (cached) return cached;

	const bytesCopy = new Uint8Array(wasmBinary.byteLength);
	bytesCopy.set(wasmBinary);
	const mod = new WebAssembly.Module(bytesCopy);
	if (compiledModuleCache.size >= MAX_MODULE_CACHE) {
		let removed = 0;
		for (const oldest of compiledModuleCache.keys()) {
			compiledModuleCache.delete(oldest);
			if (++removed >= MODULE_CACHE_EVICT_BATCH) break;
		}
	}
	compiledModuleCache.set(key, mod);
	return mod;
}

// ---------------------------------------------------------------------------
// JS <-> Tagged WASM Value Conversion Helpers
// ---------------------------------------------------------------------------

function unboxWasmValToJs(
	val: bigint,
	memory: WebAssembly.Memory,
	doc: VirtualDocument,
	exports?: WasmRuntimeExports | null,
	debugInfo?: WasmDebugInfo,
	seen?: Map<number, unknown>,
): unknown {
	const u = val & 0xffffffffffffffffn;
	const tagHi = Number((u >> 32n) & 0xffffffffn);
	const payload = Number(u & 0xffffffffn);

	switch (tagHi) {
		case TAG_HI_UNDEF:
			return undefined;
		case TAG_HI_NULL:
			return null;
		case TAG_HI_BOOL:
			return payload !== 0;
		case TAG_HI_STR: {
			const dv = getMemoryDataView(memory);
			if (payload === 0 || payload + 8 > dv.byteLength) return '';
			const len = dv.getUint32(payload + 4, true);
			if (payload + 8 + len > dv.byteLength) return '';
			return textDecoder.decode(
				new Uint8Array(memory.buffer, payload + 8, len),
			);
		}
		case TAG_HI_OBJ: {
			const dv = getMemoryDataView(memory);
			if (payload === 0 || payload + 16 > dv.byteLength) return {};
			const memo = seen ?? new Map<number, unknown>();
			const cached = memo.get(payload);
			if (cached !== undefined) return cached;
			const count = dv.getUint32(payload + 4, true);
			const entriesPtr = dv.getUint32(payload + 12, true);
			const obj: Record<string, unknown> = {};
			memo.set(payload, obj);
			for (let i = 0; i < count; i++) {
				const entryPtr = entriesPtr + i * 16;
				if (entryPtr + 16 > dv.byteLength) break;
				const keyStrPtr = dv.getUint32(entryPtr, true);
				if (keyStrPtr === 0 || keyStrPtr + 8 > dv.byteLength) continue;
				const keyLen = dv.getUint32(keyStrPtr + 4, true);
				if (keyStrPtr + 8 + keyLen > dv.byteLength) continue;
				const key = textDecoder.decode(
					new Uint8Array(memory.buffer, keyStrPtr + 8, keyLen),
				);
				const entryVal = dv.getBigUint64(entryPtr + 8, true);
				const unboxed = unboxWasmValToJs(
					entryVal,
					memory,
					doc,
					exports,
					debugInfo,
					memo,
				);
				if (key === '__proto__') {
					Object.defineProperty(obj, key, {
						value: unboxed,
						writable: true,
						enumerable: true,
						configurable: true,
					});
				} else {
					obj[key] = unboxed;
				}
			}
			return obj;
		}
		case TAG_HI_ARR: {
			const dv = getMemoryDataView(memory);
			if (payload === 0 || payload + 16 > dv.byteLength) return [];
			const memo = seen ?? new Map<number, unknown>();
			const cached = memo.get(payload);
			if (cached !== undefined) return cached;
			const len = dv.getUint32(payload + 4, true);
			const itemsPtr = dv.getUint32(payload + 12, true);
			if (itemsPtr >= dv.byteLength) return [];
			const maxItems = Math.floor((dv.byteLength - itemsPtr) / 8);
			const safeLen = Math.min(len, maxItems);
			const arr: unknown[] = new Array(safeLen);
			memo.set(payload, arr);
			for (let i = 0; i < safeLen; i++) {
				const itemPtr = itemsPtr + i * 8;
				if (itemPtr + 8 > dv.byteLength) break;
				arr[i] = unboxWasmValToJs(
					dv.getBigUint64(itemPtr, true),
					memory,
					doc,
					exports,
					debugInfo,
					memo,
				);
			}
			return arr;
		}
		case TAG_HI_CLOSURE: {
			const dv = getMemoryDataView(memory);
			const fnTableIdx =
				payload !== 0 && payload + 8 <= dv.byteLength
					? dv.getUint32(payload + 4, true)
					: 0;
			const fnInfo = debugInfo?.functions[fnTableIdx];
			const fnSource =
				fnInfo?.source ?? `function () { [wasm closure #${fnTableIdx}] }`;
			const fnName =
				fnInfo?.name && fnInfo.name !== '<anonymous>' ? fnInfo.name : '';
			const handle = function (...args: number[]): number {
				if (!exports) return Number.NaN;
				return exports.__vdom_invoke(
					payload,
					args.length > 0 ? args[0] : Number.NaN,
				);
			} as unknown as WasmClosureHandle;
			Object.defineProperties(handle, {
				name: { value: fnName, configurable: true },
				closurePtr: { value: payload, enumerable: true },
				fnTableIdx: { value: fnTableIdx, enumerable: true },
				toString: {
					value: () => fnSource,
					configurable: true,
					writable: true,
				},
			});
			return handle;
		}
		case TAG_HI_DOM:
			return resolveNodeById(doc, payload);
		default: {
			f64ScratchView.setBigUint64(0, u, true);
			return f64ScratchView.getFloat64(0, true);
		}
	}
}

let cachedMemBuf: ArrayBufferLike | null = null;
let cachedMemU8: Uint8Array | null = null;
const tzOffsetCache = new Map<number, number>();
function cachedTimezoneOffset(ms: number): number {
	const bucket = Math.floor((Number.isFinite(ms) ? ms : Date.now()) / 900_000);
	const hit = tzOffsetCache.get(bucket);
	if (hit !== undefined) return hit;
	const off = new Date(bucket * 900_000).getTimezoneOffset();
	if (tzOffsetCache.size >= 256) {
		const oldest = tzOffsetCache.keys().next().value;
		if (oldest !== undefined) tzOffsetCache.delete(oldest);
	}
	tzOffsetCache.set(bucket, off);
	return off;
}
function cachedMemoryU8(memory: WebAssembly.Memory): Uint8Array {
	const buf = memory.buffer;
	if (buf !== cachedMemBuf || !cachedMemU8) {
		cachedMemBuf = buf;
		cachedMemU8 = new Uint8Array(buf);
	}
	return cachedMemU8;
}

function boxJsValToWasm(val: unknown, exports: WasmRuntimeExports): bigint {
	if (val === undefined) return VAL_UNDEF;
	if (val === null) return VAL_NULL;
	if (typeof val === 'boolean') return val ? VAL_TRUE : VAL_FALSE;
	if (typeof val === 'number') {
		f64ScratchView.setFloat64(0, val, true);
		return f64ScratchView.getBigUint64(0, true);
	}
	if (typeof val === 'string') {
		const len = val.length;
		if (len <= 128) {
			let ascii = true;
			for (let i = 0; i < len; i++) {
				if (val.charCodeAt(i) >= 0x80) {
					ascii = false;
					break;
				}
			}
			if (ascii) {
				const ptr = exports.__vdom_alloc_str(len);
				const mem = cachedMemoryU8(exports.memory);
				const base = ptr + 8;
				for (let i = 0; i < len; i++) mem[base + i] = val.charCodeAt(i);
				return (BigInt(TAG_HI_STR) << 32n) | BigInt(ptr >>> 0);
			}
		}
		const utf8 = textEncoder.encode(val);
		const ptr = exports.__vdom_alloc_str(utf8.byteLength);
		cachedMemoryU8(exports.memory).set(utf8, ptr + 8);
		return (BigInt(TAG_HI_STR) << 32n) | BigInt(ptr >>> 0);
	}
	if (val instanceof VirtualNode) {
		return (BigInt(TAG_HI_DOM) << 32n) | BigInt(val.nodeId >>> 0);
	}
	return VAL_UNDEF;
}

// ---------------------------------------------------------------------------
// VirtualDOM Host Bridge
// ---------------------------------------------------------------------------

function resolveNodeById(
	doc: VirtualDocument,
	nodeId: number,
): VirtualNode | null {
	if (nodeId === 0) return doc;
	const direct = doc.getNodeById(nodeId);
	if (direct) return direct;
	const wanted = String(nodeId);
	const walk = (node: VirtualNode): VirtualNode | null => {
		if (node instanceof VirtualElement) {
			if (node.getAttribute(SSR_NODE_ID_ATTR) === wanted) return node;
		}
		for (const child of node.childNodes) {
			const hit = walk(child);
			if (hit) return hit;
		}
		return null;
	};
	return walk(doc);
}

function readShadowStack(memory: WebAssembly.Memory): WasmShadowStackFrame[] {
	const dv = getMemoryDataView(memory);
	const depth = Math.min(dv.getUint32(HDR_STACK_DEPTH, true), SHADOW_STACK_MAX);
	const frames: WasmShadowStackFrame[] = [];
	for (let i = 0; i < depth; i++) {
		const base = SHADOW_STACK_BASE + i * 8;
		frames.push({
			fnTableIdx: dv.getUint32(base, true),
			locIdx: dv.getUint32(base + 4, true),
		});
	}
	return frames;
}

export function createVirtualDomWasmHost(
	doc: VirtualDocument,
	options?: VirtualDomWasmHostOptions,
): WasmDomHost {
	let boundExports: WasmRuntimeExports | null = null;
	let boundDebugInfo: WasmDebugInfo | undefined;
	const listeners: WasmListenerRecord[] = [];
	const logs: string[] = [];
	const globals: Record<string, unknown> = options?.globals ?? {};

	const readUtf8 = (ptr: number, len: number): string => {
		if (!boundExports || len <= 0) return '';
		const view = new Uint8Array(boundExports.memory.buffer, ptr, len);
		return textDecoder.decode(view);
	};

	const bindListenerRecord = (record: WasmListenerRecord): void => {
		const target = resolveNodeById(doc, record.nodeId);
		if (!target) return;
		target.addEventListener(record.eventType, (_event: VirtualEvent) => {
			if (!boundExports) return;
			boundExports.__vdom_invoke(record.closurePtr, Number.NaN);
		});
	};

	return {
		document: doc,
		listeners,
		logs,
		globals,
		bindInstance(
			instance: WebAssembly.Instance,
			debugInfo?: WasmDebugInfo,
		): void {
			boundExports = instance.exports as unknown as WasmRuntimeExports;
			boundDebugInfo = debugInfo;
		},
		bindListenerRecord,
		createImports(): WebAssembly.Imports {
			return {
				env: {
					vdom_get_by_id: (strPtr: number, strLen: number): number => {
						const id = readUtf8(strPtr, strLen);
						const el = doc.getElementById(id);
						return el ? el.nodeId : 0;
					},
					vdom_create_el: (tagPtr: number, tagLen: number): number => {
						const tag = readUtf8(tagPtr, tagLen);
						const el = doc.createElement(tag);
						return el.nodeId;
					},
					vdom_append_child: (
						parentNodeId: number,
						childNodeId: number,
					): number => {
						const parent = resolveNodeById(doc, parentNodeId);
						const child = resolveNodeById(doc, childNodeId);
						if (!parent || !child) return 0;
						parent.appendChild(child);
						return child.nodeId;
					},
					vdom_set_text: (
						nodeId: number,
						strPtr: number,
						strLen: number,
					): void => {
						const node = resolveNodeById(doc, nodeId);
						if (!node) return;
						node.textContent = readUtf8(strPtr, strLen);
					},
					vdom_get_text: (
						nodeId: number,
						outBufPtr: number,
						maxLen: number,
					): number => {
						const node = resolveNodeById(doc, nodeId);
						const text = node?.textContent ?? '';
						return writeStringToBuf(text, boundExports?.memory, outBufPtr, maxLen);
					},
					vdom_set_attr: (
						nodeId: number,
						namePtr: number,
						nameLen: number,
						valPtr: number,
						valLen: number,
					): void => {
						const node = resolveNodeById(doc, nodeId);
						if (!(node instanceof VirtualElement)) return;
						node.setAttribute(
							readUtf8(namePtr, nameLen),
							readUtf8(valPtr, valLen),
						);
					},
					vdom_get_attr: (
						nodeId: number,
						namePtr: number,
						nameLen: number,
						outBufPtr: number,
						maxLen: number,
					): number => {
						const node = resolveNodeById(doc, nodeId);
						if (!(node instanceof VirtualElement)) return -1;
						const val = node.getAttribute(readUtf8(namePtr, nameLen));
						if (val === null) return -1;
						return writeStringToBuf(val, boundExports?.memory, outBufPtr, maxLen);
					},
					vdom_add_listener: (
						nodeId: number,
						typePtr: number,
						typeLen: number,
						closurePtr: number,
					): void => {
						const eventType = readUtf8(typePtr, typeLen);
						const rec: WasmListenerRecord = { nodeId, eventType, closurePtr };
						listeners.push(rec);
						bindListenerRecord(rec);
					},
					global_get: (namePtr: number, nameLen: number): bigint => {
						if (!boundExports) return VAL_UNDEF;
						const name = readUtf8(namePtr, nameLen);
						if (Object.prototype.hasOwnProperty.call(globals, name)) {
							return boxJsValToWasm(globals[name], boundExports);
						}
						return VAL_UNDEF;
					},
					global_set: (namePtr: number, nameLen: number, val: bigint): void => {
						if (!boundExports) return;
						const name = readUtf8(namePtr, nameLen);
						globals[name] = unboxWasmValToJs(
							val,
							boundExports.memory,
							doc,
							boundExports,
							boundDebugInfo,
						);
					},
					global_call: (
						namePtr: number,
						nameLen: number,
						arg0: bigint,
						arg1: bigint,
					): bigint => {
						if (!boundExports) return VAL_UNDEF;
						const name = readUtf8(namePtr, nameLen);
						if (name === '__js_f64_to_str') {
							f64ScratchView.setBigUint64(0, BigInt.asUintN(64, arg0), true);
							const num = f64ScratchView.getFloat64(0, true);
							return boxJsValToWasm(String(num), boundExports);
						}
						if (name === '__rw_date_now_ms') {
							return boxJsValToWasm(Date.now(), boundExports);
						}
						if (name === '__rw_now_ms') {
							if (typeof globals.__rw_now_ms === 'function') {
								const res = (globals.__rw_now_ms as () => unknown)();
								return boxJsValToWasm(res, boundExports);
							}
							return boxJsValToWasm(Date.now(), boundExports);
						}
						if (name === '__rw_tz_offset_min') {
							f64ScratchView.setBigUint64(0, BigInt.asUintN(64, arg0), true);
							const ms = f64ScratchView.getFloat64(0, true);
							const offMin = cachedTimezoneOffset(ms);
							return boxJsValToWasm(offMin, boundExports);
						}
						if (name === '__promise_drain') {
							if (typeof boundExports.__promise_drain === 'function') {
								boundExports.__promise_drain();
							}
							return VAL_UNDEF;
						}
						const fn = globals[name];
						if (typeof fn !== 'function') return VAL_UNDEF;
						const a0 = unboxWasmValToJs(
							arg0,
							boundExports.memory,
							doc,
							boundExports,
							boundDebugInfo,
						);
						const a1 = unboxWasmValToJs(
							arg1,
							boundExports.memory,
							doc,
							boundExports,
							boundDebugInfo,
						);
						const callArgs: unknown[] = [];
						if (arg1 !== VAL_UNDEF) {
							callArgs.push(a0, a1);
						} else if (arg0 !== VAL_UNDEF) {
							callArgs.push(a0);
						}
						const res = (fn as (...args: unknown[]) => unknown)(...callArgs);
						return boxJsValToWasm(res, boundExports);
					},
					throw_error: (
						namePtr: number,
						nameLen: number,
						msgPtr: number,
						msgLen: number,
						locIdx: number,
					): void => {
						const errName = readUtf8(namePtr, nameLen) || 'Error';
						const errMsg = readUtf8(msgPtr, msgLen);
						let frames: WasmShadowStackFrame[] = [];
						if (boundExports) {
							frames = readShadowStack(boundExports.memory);
							if (frames.length > 0) {
								frames[frames.length - 1].locIdx = locIdx;
							}
							// Reset shadow stack depth after unwinding
							getMemoryDataView(boundExports.memory).setUint32(
								HDR_STACK_DEPTH,
								0,
								true,
							);
						}
						const formatted = formatWasmStackTrace(
							errName,
							errMsg,
							frames,
							boundDebugInfo,
						);
						const Ctor =
							errName === 'TypeError'
								? TypeError
								: errName === 'RangeError'
									? RangeError
									: Error;
						const err = new Ctor(errMsg);
						err.name = errName;
						err.stack = formatted;
						throw err;
					},
					log: (strPtr: number, strLen: number): void => {
						const msg = readUtf8(strPtr, strLen);
						logs.push(msg);
						options?.onLog?.(msg);
					},
				},
			};
		},
	};
}

function asDomHost(domHostOrDoc: WasmDomHost | VirtualDocument): WasmDomHost {
	if (domHostOrDoc instanceof VirtualDocument) {
		return createVirtualDomWasmHost(domHostOrDoc);
	}
	return domHostOrDoc;
}

/**
 * Create a JS-callable handle for a WASM closure pointer with exact
 * `Function.prototype.toString()` parity returning the original JS source.
 */
export function getWasmClosureHandle(
	runtime: WasmRuntimeInstance,
	closurePtr: number,
): WasmClosureHandle {
	const dv = getMemoryDataView(runtime.memory);
	const fnTableIdx = dv.getUint32(closurePtr + 4, true);
	const fnInfo = runtime.debugInfo?.functions[fnTableIdx];
	const fnSource =
		fnInfo?.source ?? `function () { [wasm closure #${fnTableIdx}] }`;
	const fnName =
		fnInfo?.name && fnInfo.name !== '<anonymous>' ? fnInfo.name : '';

	const handle = function (...args: number[]): number {
		return runtime.exports.__vdom_invoke(
			closurePtr,
			args.length > 0 ? args[0] : Number.NaN,
		);
	} as unknown as WasmClosureHandle;

	Object.defineProperties(handle, {
		name: { value: fnName, configurable: true },
		closurePtr: { value: closurePtr, enumerable: true },
		fnTableIdx: { value: fnTableIdx, enumerable: true },
		toString: {
			value: () => fnSource,
			configurable: true,
			writable: true,
		},
	});

	return handle;
}

function makeRuntimeHandle(
	instance: WebAssembly.Instance,
	exports: WasmRuntimeExports,
	wasmBinary: Uint8Array,
	wasmHash: bigint,
	domHost: WasmDomHost,
	debugInfo?: WasmDebugInfo,
): WasmRuntimeInstance {
	const rt: WasmRuntimeInstance = {
		instance,
		exports,
		memory: exports.memory,
		wasmBinary,
		wasmHash,
		listeners: domHost.listeners,
		domHost,
		logs: domHost.logs,
		debugInfo,
		invoke(closurePtr: number, arg?: number): number {
			return exports.__vdom_invoke(closurePtr, arg ?? Number.NaN);
		},
		getHeapTop(): number {
			return exports.__vdom_get_heap_top();
		},
		getWasmClosureHandle(closurePtr: number): WasmClosureHandle {
			return getWasmClosureHandle(rt, closurePtr);
		},
	};
	return rt;
}

// ---------------------------------------------------------------------------
// Public API: Compile, Run, Snapshot, Restore
// ---------------------------------------------------------------------------

/**
 * Compile guest JavaScript source directly to an executable WebAssembly binary
 * using the Rust + OXC `js2wasm.wasm` compiler.
 */
export function compileJsToWasm(
	source: string,
	options?: CompileJsToWasmOptions,
): CompiledWasmModule {
	const scriptUrl = options?.scriptUrl ?? '<anonymous>';
	const cacheable = source.length <= MAX_SOURCE_KEY_LENGTH;
	const cacheKey = cacheable ? `${scriptUrl}\0${source}` : '';
	if (cacheable) {
		const cached = sourceCompileCache.get(cacheKey);
		if (cached) {
			return { ...cached, wasmBinary: cached.wasmBinary.slice() };
		}
	}
	const t0 = performance.now();
	const compiled = compileJsWithRust(source, scriptUrl);
	const compileMs = performance.now() - t0;
	const result: CompiledWasmModule = {
		wasmBinary: compiled.wasmBinary,
		wasmHash: fnv1a64Bytes(compiled.wasmBinary),
		functionCount: compiled.functionCount,
		staticStringCount: compiled.staticStringCount,
		initialHeapTop: compiled.initialHeapTop,
		compileMs,
		debugInfo: compiled.debugInfo,
	};
	if (cacheable && result.wasmBinary.byteLength <= MAX_SOURCE_COMPILE_BYTES) {
		const bytes = result.wasmBinary.byteLength;
		if (
			sourceCompileCache.size >= MAX_SOURCE_COMPILE_CACHE ||
			(sourceCompileCache.size > 0 &&
				sourceCompileCacheBytes + bytes > MAX_SOURCE_COMPILE_BYTES)
		) {
			const countOverflow = sourceCompileCache.size >= MAX_SOURCE_COMPILE_CACHE;
			const targetRemove = countOverflow
				? Math.max(1, MAX_SOURCE_COMPILE_CACHE >> 3)
				: 1;
			let removed = 0;
			for (const [oldestKey, oldest] of sourceCompileCache) {
				sourceCompileCache.delete(oldestKey);
				sourceCompileCacheBytes -= oldest.wasmBinary.byteLength;
				removed++;
				if (
					sourceCompileCache.size < MAX_SOURCE_COMPILE_CACHE &&
					sourceCompileCacheBytes + bytes <= MAX_SOURCE_COMPILE_BYTES &&
					removed >= targetRemove
				) {
					break;
				}
			}
		}
		sourceCompileCache.set(cacheKey, {
			...result,
			wasmBinary: result.wasmBinary.slice(),
		});
		sourceCompileCacheBytes += bytes;
	}
	return result;
}

/**
 * Instantiate a compiled WASM module against a `VirtualDocument` or `WasmDomHost`
 * and execute its `__vdom_main()` boot entrypoint.
 */
export function runWasmRuntime(
	compiled: CompiledWasmModule | Uint8Array,
	domHostOrDoc: WasmDomHost | VirtualDocument,
): WasmRuntimeInstance {
	const wasmBinary =
		compiled instanceof Uint8Array ? compiled : compiled.wasmBinary;
	const wasmHash =
		compiled instanceof Uint8Array ? fnv1a64Bytes(compiled) : compiled.wasmHash;
	const debugInfo =
		compiled instanceof Uint8Array ? undefined : compiled.debugInfo;
	const domHost = asDomHost(domHostOrDoc);
	const mod = getOrCompileModule(wasmBinary, wasmHash);
	const instance = new WebAssembly.Instance(mod, domHost.createImports());
	domHost.bindInstance(instance, debugInfo);

	const exports = instance.exports as unknown as WasmRuntimeExports;
	exports.__vdom_main();
	if (typeof exports.__promise_drain === 'function') {
		exports.__promise_drain();
	}

	return makeRuntimeHandle(
		instance,
		exports,
		wasmBinary,
		wasmHash,
		domHost,
		debugInfo,
	);
}

/**
 * Snapshot a live WASM runtime with a single flat linear-memory `memcpy`
 * (`memory.buffer[0..heapTop]`) plus registered DOM listener pointers.
 */
export function snapshotWasmRuntime(
	runtime: WasmRuntimeInstance,
	listeners?: ReadonlyArray<WasmListenerRecord>,
): WasmHeapSnapshot {
	const heapTop = runtime.exports.__vdom_get_heap_top();
	const heapBytes = new Uint8Array(runtime.memory.buffer, 0, heapTop).slice();
	const capturedListeners = (listeners ?? runtime.listeners).map((l) => ({
		nodeId: l.nodeId,
		eventType: l.eventType,
		closurePtr: l.closurePtr,
	}));

	const snap: WasmHeapSnapshot = {
		version: 1,
		wasmBinary: runtime.wasmBinary,
		wasmHash: runtime.wasmHash,
		heapTop,
		heapBytes,
		listeners: capturedListeners,
	};
	if (runtime.debugInfo) snap.debugInfo = runtime.debugInfo;
	return snap;
}

/**
 * Instantly restore a WASM linear-memory heap snapshot into a fresh client
 * `WebAssembly.Instance` + `VirtualDocument` without re-running `__vdom_main()`.
 */
export function restoreWasmRuntime(
	snapshot: WasmHeapSnapshot,
	domHostOrDoc: WasmDomHost | VirtualDocument,
): WasmRuntimeInstance {
	const domHost = asDomHost(domHostOrDoc);
	const mod = getOrCompileModule(snapshot.wasmBinary, snapshot.wasmHash);
	const instance = new WebAssembly.Instance(mod, domHost.createImports());
	domHost.bindInstance(instance, snapshot.debugInfo);

	const exports = instance.exports as unknown as WasmRuntimeExports;
	const mem = exports.memory;
	if (snapshot.heapBytes.byteLength > mem.buffer.byteLength) {
		const needBytes = snapshot.heapBytes.byteLength - mem.buffer.byteLength;
		const needPages = Math.ceil(needBytes / 65536);
		mem.grow(needPages);
	}

	// Single flat memcpy straight into linear memory, no __vdom_main()!
	new Uint8Array(mem.buffer).set(snapshot.heapBytes, 0);
	exports.__vdom_set_heap_top(snapshot.heapTop);

	// Re-bind all DOM listeners to invoke restored WASM closure pointers
	for (const rec of snapshot.listeners) {
		const copy: WasmListenerRecord = {
			nodeId: rec.nodeId,
			eventType: rec.eventType,
			closurePtr: rec.closurePtr,
		};
		domHost.listeners.push(copy);
		domHost.bindListenerRecord(copy);
	}

	return makeRuntimeHandle(
		instance,
		exports,
		snapshot.wasmBinary,
		snapshot.wasmHash,
		domHost,
		snapshot.debugInfo,
	);
}

export { fnv1a64UrlHash as hashWasmModuleUrl, initJs2Wasm };
